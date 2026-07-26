import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageFunctionToolCall,
} from "openai/resources/chat/completions";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmReply {
  content: string;
  toolCalls: ChatCompletionMessageFunctionToolCall[];
  usage: TokenUsage;
}

export interface ToolSessionState {
  cwd: string;
  originalFiles: Record<string, string | null>;
}

export interface SavedSession {
  id: string;
  title: string;
  createdAt: string;
  savedAt: string;
  model: string;
  messages: ChatCompletionMessageParam[];
  tools: ToolSessionState;
  usage: TokenUsage;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  savedAt: string;
  model: string;
  messageCount: number;
  totalTokens: number;
}

export class CancelledError extends Error {
  constructor(message = "Operation cancelled.") {
    super(message);
    this.name = "CancelledError";
  }
}

export function isCancelledError(error: unknown): boolean {
  return (
    error instanceof CancelledError ||
    (error instanceof Error &&
      (error.name === "AbortError" || error.name === "CancelledError"))
  );
}
