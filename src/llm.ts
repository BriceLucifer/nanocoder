import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  BadRequestError,
  RateLimitError,
} from "openai";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionChunk,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type {
  LlmReply,
  TokenUsage,
} from "./types.ts";
import {
  CancelledError,
  isCancelledError,
} from "./types.ts";

export interface LlmChatOptions {
  onToken?: (token: string, completeText: string) => void;
  signal?: AbortSignal;
}

export interface LanguageModel {
  chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    options?: LlmChatOptions,
  ): Promise<LlmReply>;
  summarize(
    transcript: string,
    signal?: AbortSignal,
  ): Promise<string>;
  getModel(): string;
  setModel(model: string): void;
  getUsage(): TokenUsage;
  setUsage(usage: TokenUsage): void;
  resetUsage(): void;
}

interface ToolCallBuilder {
  id: string;
  name: string;
  arguments: string;
}

export class Llm implements LanguageModel {
  private client: OpenAI;
  private model: string;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;

  constructor(apiKey: string, model: string, baseUrl?: string) {
    const options: ConstructorParameters<typeof OpenAI>[0] = {
      apiKey: apiKey,
    };

    if (baseUrl) {
      options.baseURL = baseUrl;
    }

    this.client = new OpenAI(options);
    this.model = model;
  }

  async chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    options: LlmChatOptions = {},
  ): Promise<LlmReply> {
    const parameters: ChatCompletionCreateParamsStreaming = {
      model: this.model,
      messages: messages,
      stream: true,
      stream_options: {
        include_usage: true,
      },
    };

    if (tools.length > 0) {
      parameters.tools = tools;
      parameters.parallel_tool_calls = true;
    }

    let stream: AsyncIterable<ChatCompletionChunk>;

    try {
      stream = await this.createStream(parameters, options.signal);
    } catch (error) {
      if (!(error instanceof BadRequestError)) {
        throw error;
      }

      delete parameters.stream_options;
      stream = await this.createStream(parameters, options.signal);
    }

    const contentParts: string[] = [];
    const toolCallBuilders = new Map<number, ToolCallBuilder>();
    let promptTokens = 0;
    let completionTokens = 0;

    try {
      for await (const chunk of stream) {
        if (options.signal?.aborted) {
          throw new CancelledError();
        }

        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens || 0;
          completionTokens = chunk.usage.completion_tokens || 0;
        }

        const choice = chunk.choices[0];

        if (!choice) {
          continue;
        }

        const token = choice.delta.content;

        if (token) {
          contentParts.push(token);
          options.onToken?.(token, contentParts.join(""));
        }

        for (const delta of choice.delta.tool_calls || []) {
          const builder =
            toolCallBuilders.get(delta.index) || {
              id: "",
              name: "",
              arguments: "",
            };

          if (delta.id) {
            builder.id = delta.id;
          }

          if (delta.function?.name) {
            builder.name += delta.function.name;
          }

          if (delta.function?.arguments) {
            builder.arguments += delta.function.arguments;
          }

          toolCallBuilders.set(delta.index, builder);
        }
      }
    } catch (error) {
      if (options.signal?.aborted || isCancelledError(error)) {
        throw new CancelledError();
      }

      throw error;
    }

    this.totalPromptTokens += promptTokens;
    this.totalCompletionTokens += completionTokens;

    const toolCalls: ChatCompletionMessageFunctionToolCall[] = [];

    for (const [index, builder] of [...toolCallBuilders].sort(
      function (left, right) {
        return left[0] - right[0];
      },
    )) {
      toolCalls.push({
        id: builder.id || `tool-call-${Date.now()}-${index}`,
        type: "function",
        function: {
          name: builder.name,
          arguments: builder.arguments || "{}",
        },
      });
    }

    return {
      content: contentParts.join(""),
      toolCalls: toolCalls,
      usage: {
        promptTokens: promptTokens,
        completionTokens: completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  async summarize(
    transcript: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const reply = await this.chat(
      [
        {
          role: "system",
          content:
            "Summarize the coding session for another agent. Preserve the user's goal, decisions, files changed, commands run, errors, and unfinished work. Be concise and factual.",
        },
        {
          role: "user",
          content: transcript,
        },
      ],
      [],
      signal ? { signal: signal } : {},
    );

    return reply.content || "No useful summary was produced.";
  }

  getModel(): string {
    return this.model;
  }

  setModel(model: string): void {
    const trimmed = model.trim();

    if (!trimmed) {
      throw new Error("Model name cannot be empty.");
    }

    this.model = trimmed;
  }

  getUsage(): TokenUsage {
    return {
      promptTokens: this.totalPromptTokens,
      completionTokens: this.totalCompletionTokens,
      totalTokens:
        this.totalPromptTokens + this.totalCompletionTokens,
    };
  }

  setUsage(usage: TokenUsage): void {
    this.totalPromptTokens = Math.max(0, usage.promptTokens);
    this.totalCompletionTokens = Math.max(
      0,
      usage.completionTokens,
    );
  }

  resetUsage(): void {
    this.totalPromptTokens = 0;
    this.totalCompletionTokens = 0;
  }

  private async createStream(
    parameters: ChatCompletionCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<ChatCompletionChunk>> {
    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw new CancelledError();
      }

      try {
        if (signal) {
          return await this.client.chat.completions.create(
            parameters,
            { signal: signal },
          );
        }

        return await this.client.chat.completions.create(parameters);
      } catch (error) {
        if (
          signal?.aborted ||
          isCancelledError(error)
        ) {
          throw new CancelledError();
        }

        if (
          attempt === maxAttempts - 1 ||
          !isRetryableError(error)
        ) {
          throw error;
        }

        await wait(2 ** attempt * 1_000, signal);
      }
    }

    throw new Error("The model request failed after three attempts.");
  }
}

function isRetryableError(error: unknown): boolean {
  if (
    error instanceof RateLimitError ||
    error instanceof APIConnectionTimeoutError ||
    error instanceof APIConnectionError
  ) {
    return true;
  }

  if (error instanceof APIError) {
    return (error.status || 0) >= 500;
  }

  return false;
}

function wait(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise(function (resolvePromise, rejectPromise) {
    if (signal?.aborted) {
      rejectPromise(new CancelledError());
      return;
    }

    const timer = setTimeout(function () {
      signal?.removeEventListener("abort", cancel);
      resolvePromise();
    }, milliseconds);

    function cancel(): void {
      clearTimeout(timer);
      rejectPromise(new CancelledError());
    }

    signal?.addEventListener("abort", cancel, { once: true });
  });
}
