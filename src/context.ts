import type {
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";

export interface CompressionResult {
  messages: ChatCompletionMessageParam[];
  changed: boolean;
  description: string;
  beforeTokens: number;
  afterTokens: number;
}

export type Summarize = (
  transcript: string,
  signal?: AbortSignal,
) => Promise<string>;

export class ContextManager {
  private maxTokens: number;

  constructor(maxTokens: number) {
    this.maxTokens = maxTokens;
  }

  estimate(messages: ChatCompletionMessageParam[]): number {
    return estimateTokens(messages);
  }

  getMaxTokens(): number {
    return this.maxTokens;
  }

  async compress(
    inputMessages: ChatCompletionMessageParam[],
    summarize: Summarize,
    force = false,
    signal?: AbortSignal,
  ): Promise<CompressionResult> {
    let messages = structuredClone(inputMessages);
    const beforeTokens = estimateTokens(messages);
    const actions: string[] = [];

    if (force || beforeTokens > this.maxTokens * 0.5) {
      const snipped = snipOldToolOutputs(messages);

      if (snipped > 0) {
        actions.push(`trimmed ${snipped} old tool output(s)`);
      }
    }

    let currentTokens = estimateTokens(messages);

    if (
      (force || currentTokens > this.maxTokens * 0.7) &&
      messages.length > 6
    ) {
      const splitAt = findSafeSplit(messages, force ? 4 : 8);

      if (splitAt > 0) {
        const oldMessages = messages.slice(0, splitAt);
        const recentMessages = messages.slice(splitAt);
        const transcript = makeTranscript(oldMessages);
        const summary = await summarize(transcript, signal);

        messages = [
          {
            role: "system",
            content:
              "Summary of earlier conversation and completed work:\n" +
              summary,
          },
          ...recentMessages,
        ];

        actions.push("summarized older conversation");
      }
    }

    currentTokens = estimateTokens(messages);

    if (
      currentTokens > this.maxTokens * 0.9 &&
      messages.length > 4
    ) {
      const splitAt = findSafeSplit(messages, 4);

      if (splitAt > 0) {
        const oldMessages = messages.slice(0, splitAt);
        const recentMessages = messages.slice(splitAt);
        const fallbackSummary = makeLocalSummary(oldMessages);

        messages = [
          {
            role: "system",
            content:
              "Compressed record of earlier conversation:\n" +
              fallbackSummary,
          },
          ...recentMessages,
        ];

        actions.push("collapsed remaining old context");
      }
    }

    const afterTokens = estimateTokens(messages);

    return {
      messages: messages,
      changed: actions.length > 0,
      description: actions.join("; "),
      beforeTokens: beforeTokens,
      afterTokens: afterTokens,
    };
  }
}

export function estimateTokens(
  messages: ChatCompletionMessageParam[],
): number {
  let characters = 0;

  for (const message of messages) {
    characters += JSON.stringify(message).length;
  }

  return Math.max(1, Math.ceil(characters / 3));
}

function snipOldToolOutputs(
  messages: ChatCompletionMessageParam[],
): number {
  let changed = 0;
  const keepFrom = Math.max(0, messages.length - 6);

  for (let index = 0; index < keepFrom; index += 1) {
    const message = messages[index];

    if (!message || message.role !== "tool") {
      continue;
    }

    const content = contentToText(message.content);

    if (content.length <= 4_000) {
      continue;
    }

    const shortened =
      content.slice(0, 2_500) +
      "\n\n... old tool output trimmed ...\n\n" +
      content.slice(-750);

    const replacement: ChatCompletionToolMessageParam = {
      role: "tool",
      tool_call_id: message.tool_call_id,
      content: shortened,
    };

    messages[index] = replacement;
    changed += 1;
  }

  return changed;
}

function findSafeSplit(
  messages: ChatCompletionMessageParam[],
  keepRecentMessages: number,
): number {
  const target = Math.max(1, messages.length - keepRecentMessages);

  for (let index = target; index >= 1; index -= 1) {
    const message = messages[index];

    if (message?.role === "user") {
      return index;
    }
  }

  return 0;
}

function makeTranscript(
  messages: ChatCompletionMessageParam[],
): string {
  const lines: string[] = [];

  for (const message of messages) {
    const text = contentToText(message.content);
    const toolNames =
      message.role === "assistant" && message.tool_calls
        ? message.tool_calls
            .map(function (call) {
              return call.type === "function"
                ? call.function.name
                : "custom_tool";
            })
            .join(", ")
        : "";

    lines.push(
      toolNames
        ? `${message.role} [tools: ${toolNames}]: ${text}`
        : `${message.role}: ${text}`,
    );
  }

  const transcript = lines.join("\n\n");

  if (transcript.length <= 60_000) {
    return transcript;
  }

  return (
    transcript.slice(0, 45_000) +
    "\n\n... transcript shortened ...\n\n" +
    transcript.slice(-10_000)
  );
}

function makeLocalSummary(
  messages: ChatCompletionMessageParam[],
): string {
  const lines: string[] = [];

  for (const message of messages) {
    const text = contentToText(message.content)
      .replaceAll(/\s+/g, " ")
      .trim();

    if (!text) {
      continue;
    }

    lines.push(`${message.role}: ${text.slice(0, 300)}`);
  }

  return lines.slice(-30).join("\n");
}

function contentToText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (content === null || content === undefined) {
    return "";
  }

  return JSON.stringify(content);
}
