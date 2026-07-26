import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";
import { ContextManager } from "./context.ts";
import type { LanguageModel } from "./llm.ts";
import { getSystemPrompt } from "./prompt.ts";
import type {
  SavedSession,
  TokenUsage,
  ToolSessionState,
} from "./types.ts";
import {
  CancelledError,
  isCancelledError,
} from "./types.ts";
import {
  ToolRunner,
  tools,
  toolsWithoutSubagent,
} from "@tool";
import type { ToolResult } from "@tool";

export interface AgentCallbacks {
  onToken?: (token: string, completeText: string) => void;
  onToolStart?: (
    name: string,
    args: Record<string, unknown>,
    id: string,
  ) => void;
  onToolEnd?: (
    name: string,
    result: ToolResult,
    id: string,
  ) => void;
  onStatus?: (status: string) => void;
}

export interface AgentStats {
  contextTokens: number;
  maxContextTokens: number;
  messageCount: number;
  changedFileCount: number;
  usage: TokenUsage;
}

interface AgentOptions {
  maxRounds?: number;
  allowSubagents?: boolean;
}

interface ExecutedTool {
  call: ChatCompletionMessageFunctionToolCall;
  result: ToolResult;
}

export class Agent {
  private llm: LanguageModel;
  private toolRunner: ToolRunner;
  private context: ContextManager;
  private messages: ChatCompletionMessageParam[] = [];
  private maxRounds: number;
  private allowSubagents: boolean;

  constructor(
    llm: LanguageModel,
    toolRunner: ToolRunner,
    maxContextTokens: number,
    options: AgentOptions = {},
  ) {
    this.llm = llm;
    this.toolRunner = toolRunner;
    this.context = new ContextManager(maxContextTokens);
    this.maxRounds = options.maxRounds || 50;
    this.allowSubagents = options.allowSubagents ?? true;
  }

  async chat(
    userInput: string,
    callbacks: AgentCallbacks = {},
    signal?: AbortSignal,
  ): Promise<string> {
    throwIfCancelled(signal);

    // A conversation turn always starts with one user message.
    this.messages.push({
      role: "user",
      content: userInput,
    });

    await this.maybeCompress(callbacks, false, signal);

    // This loop is the core of the coding agent:
    // call the model, run requested tools, then call the model again.
    for (let round = 0; round < this.maxRounds; round += 1) {
      throwIfCancelled(signal);
      callbacks.onStatus?.(
        round === 0 ? "Thinking" : `Working · round ${round + 1}`,
      );

      const reply = await this.llm.chat(
        this.getFullMessages(),
        this.allowSubagents ? tools : toolsWithoutSubagent(),
        makeLlmOptions(callbacks, signal),
      );

      const assistantMessage: ChatCompletionAssistantMessageParam = {
        role: "assistant",
        content: reply.content || null,
      };

      if (reply.toolCalls.length > 0) {
        assistantMessage.tool_calls = reply.toolCalls;
      }

      this.messages.push(assistantMessage);

      // No tool calls means the model has finished this turn.
      if (reply.toolCalls.length === 0) {
        callbacks.onStatus?.("Ready");

        return (
          reply.content ||
          "(The model returned an empty message.)"
        );
      }

      callbacks.onStatus?.(
        `Running ${reply.toolCalls.length} tool(s)`,
      );

      const executed = await this.executeToolCalls(
        reply.toolCalls,
        callbacks,
        signal,
      );

      // The next model call must see one result for every tool call.
      for (const item of executed) {
        const toolMessage: ChatCompletionToolMessageParam = {
          role: "tool",
          tool_call_id: item.call.id,
          content: item.result.content,
        };

        this.messages.push(toolMessage);
      }

      throwIfCancelled(signal);
      await this.maybeCompress(callbacks, false, signal);
    }

    callbacks.onStatus?.("Stopped");

    return (
      `Stopped after ${this.maxRounds} tool-call rounds. ` +
      "The task may be incomplete."
    );
  }

  async compact(signal?: AbortSignal): Promise<string> {
    const result = await this.context.compress(
      this.messages,
      this.summarize.bind(this),
      true,
      signal,
    );

    this.messages = result.messages;

    if (!result.changed) {
      return "There is not enough conversation to compact yet.";
    }

    return (
      `Context compacted: ${formatNumber(result.beforeTokens)} → ` +
      `${formatNumber(result.afterTokens)} estimated tokens ` +
      `(${result.description}).`
    );
  }

  reset(): void {
    this.messages = [];
    this.llm.resetUsage();
    this.toolRunner.resetState();
  }

  setModel(model: string): void {
    this.llm.setModel(model);
  }

  getModel(): string {
    return this.llm.getModel();
  }

  getStats(): AgentStats {
    return {
      contextTokens: this.context.estimate(this.messages),
      maxContextTokens: this.context.getMaxTokens(),
      messageCount: this.messages.length,
      changedFileCount: this.toolRunner.getChangedFileCount(),
      usage: this.llm.getUsage(),
    };
  }

  getMessages(): ChatCompletionMessageParam[] {
    return structuredClone(this.messages);
  }

  getToolState(): ToolSessionState {
    return this.toolRunner.getState();
  }

  async getDiff(): Promise<string> {
    return await this.toolRunner.getDiff();
  }

  async restore(session: SavedSession): Promise<void> {
    await this.toolRunner.restoreState(session.tools);
    this.messages = structuredClone(session.messages);
    this.llm.setModel(session.model);
    this.llm.setUsage(session.usage);
  }

  private getFullMessages(): ChatCompletionMessageParam[] {
    return [
      {
        role: "system",
        content: getSystemPrompt(
          this.toolRunner.getRootDirectory(),
          this.toolRunner.getWorkingDirectory(),
        ),
      },
      ...this.messages,
    ];
  }

  private async executeToolCalls(
    calls: ChatCompletionMessageFunctionToolCall[],
    callbacks: AgentCallbacks,
    signal?: AbortSignal,
  ): Promise<ExecutedTool[]> {
    const canRunInParallel =
      calls.length > 1 &&
      calls.every((call) =>
        this.toolRunner.isParallelSafe(call.function.name),
      );

    if (canRunInParallel) {
      return await Promise.all(
        calls.map((call) =>
          this.executeOneTool(call, callbacks, signal),
        ),
      );
    }

    const results: ExecutedTool[] = [];

    for (const call of calls) {
      if (signal?.aborted) {
        results.push({
          call: call,
          result: cancelledToolResult(call.function.name),
        });
        continue;
      }

      results.push(
        await this.executeOneTool(call, callbacks, signal),
      );
    }

    return results;
  }

  private async executeOneTool(
    call: ChatCompletionMessageFunctionToolCall,
    callbacks: AgentCallbacks,
    signal?: AbortSignal,
  ): Promise<ExecutedTool> {
    const name = call.function.name || "unknown";
    const parsed = parseArguments(call.function.arguments);

    if (parsed instanceof Error) {
      const result = errorToolResult(
        name,
        `Error: ${parsed.message}`,
      );

      callbacks.onToolEnd?.(name, result, call.id);

      return {
        call: call,
        result: result,
      };
    }

    callbacks.onToolStart?.(name, parsed, call.id);

    let result: ToolResult;

    try {
      if (name === "task" && this.allowSubagents) {
        result = await this.runSubagent(
          parsed,
          callbacks,
          signal,
        );
      } else {
        result = await this.toolRunner.run(
          name,
          parsed,
          signal ? { signal: signal } : {},
        );
      }
    } catch (error) {
      result = isCancelledError(error)
        ? cancelledToolResult(name)
        : errorToolResult(name, getErrorMessage(error));
    }

    callbacks.onToolEnd?.(name, result, call.id);

    return {
      call: call,
      result: result,
    };
  }

  private async runSubagent(
    args: Record<string, unknown>,
    callbacks: AgentCallbacks,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const prompt = args.prompt;

    if (typeof prompt !== "string" || !prompt.trim()) {
      return errorToolResult(
        "task",
        "Error: prompt must be a non-empty string.",
      );
    }

    const subagent = new Agent(
      this.llm,
      this.toolRunner,
      this.context.getMaxTokens(),
      {
        maxRounds: 15,
        allowSubagents: false,
      },
    );

    const answer = await subagent.chat(
      prompt,
      {
        onToolStart: function (name, toolArgs, id) {
          callbacks.onToolStart?.(
            `task/${name}`,
            toolArgs,
            id,
          );
        },
        onToolEnd: function (name, toolResult, id) {
          callbacks.onToolEnd?.(
            `task/${name}`,
            toolResult,
            id,
          );
        },
        onStatus: function (status) {
          callbacks.onStatus?.(`Sub-agent · ${status}`);
        },
      },
      signal,
    );

    return {
      content: answer,
      display: "plain",
      title: "task · completed",
      language: null,
      changedFile: null,
      exitCode: null,
    };
  }

  private async maybeCompress(
    callbacks: AgentCallbacks,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const currentTokens = this.context.estimate(this.messages);

    if (
      !force &&
      currentTokens <= this.context.getMaxTokens() * 0.5
    ) {
      return;
    }

    callbacks.onStatus?.("Compacting context");

    const result = await this.context.compress(
      this.messages,
      this.summarize.bind(this),
      force,
      signal,
    );

    this.messages = result.messages;
  }

  private async summarize(
    transcript: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return await this.llm.summarize(transcript, signal);
  }
}

function makeLlmOptions(
  callbacks: AgentCallbacks,
  signal?: AbortSignal,
): {
  onToken?: (token: string, completeText: string) => void;
  signal?: AbortSignal;
} {
  const options: {
    onToken?: (token: string, completeText: string) => void;
    signal?: AbortSignal;
  } = {};

  if (callbacks.onToken) {
    options.onToken = callbacks.onToken;
  }

  if (signal) {
    options.signal = signal;
  }

  return options;
}

function parseArguments(
  text: string,
): Record<string, unknown> | Error {
  try {
    const value: unknown = JSON.parse(text);

    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value)
    ) {
      return new Error("Tool arguments must be a JSON object.");
    }

    return value as Record<string, unknown>;
  } catch {
    return new Error("The model returned invalid JSON arguments.");
  }
}

function cancelledToolResult(name: string): ToolResult {
  return {
    content: "Cancelled by the user.",
    display: "plain",
    title: name,
    language: null,
    changedFile: null,
    exitCode: null,
  };
}

function errorToolResult(
  name: string,
  message: string,
): ToolResult {
  return {
    content: message.startsWith("Error:")
      ? message
      : `Error: ${message}`,
    display: "plain",
    title: name,
    language: null,
    changedFile: null,
    exitCode: null,
  };
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CancelledError();
  }
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
