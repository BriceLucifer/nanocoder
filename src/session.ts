import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  join,
  resolve,
} from "node:path";
import type {
  SavedSession,
  SessionSummary,
} from "./types.ts";

export class SessionStore {
  private sessionsDirectory: string;

  constructor(rootDirectory: string) {
    this.sessionsDirectory = join(
      rootDirectory,
      ".nanocoder",
      "sessions",
    );
  }

  async save(
    session: Omit<
      SavedSession,
      "id" | "title" | "createdAt" | "savedAt"
    >,
    requestedId?: string,
  ): Promise<SavedSession> {
    await mkdir(this.sessionsDirectory, { recursive: true });

    const id = normalizeSessionId(requestedId);
    const savedAt = new Date().toISOString();
    const previous = await this.loadExisting(id);
    const saved: SavedSession = {
      id: id,
      title: makeSessionTitle(session.messages),
      createdAt:
        previous?.createdAt ||
        previous?.savedAt ||
        savedAt,
      savedAt: savedAt,
      model: session.model,
      messages: session.messages,
      tools: session.tools,
      usage: session.usage,
    };

    const path = this.getPath(id);
    const temporaryPath = `${path}.tmp`;

    await writeFile(
      temporaryPath,
      JSON.stringify(saved, null, 2),
      "utf8",
    );
    await rename(temporaryPath, path);

    return saved;
  }

  async load(id: string): Promise<SavedSession> {
    const normalizedId = normalizeSessionId(id);

    try {
      return await this.loadExact(normalizedId);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }

    const matches = (await this.list()).filter(function (
      session,
    ) {
      return session.id.startsWith(normalizedId);
    });

    if (matches.length === 0) {
      throw new Error(`Session "${id}" was not found.`);
    }

    if (matches.length > 1) {
      throw new Error(
        `Session prefix "${id}" matches more than one session.`,
      );
    }

    return await this.loadExact(matches[0]!.id);
  }

  async loadLatest(): Promise<SavedSession | null> {
    const latest = (await this.list())[0];

    if (!latest) {
      return null;
    }

    return await this.loadExact(latest.id);
  }

  private async loadExact(id: string): Promise<SavedSession> {
    const path = this.getPath(id);
    const text = await readFile(path, "utf8");
    const value: unknown = JSON.parse(text);

    if (!isSavedSession(value)) {
      throw new Error("The session file is invalid.");
    }

    return normalizeSavedSession(value);
  }

  private async loadExisting(
    id: string,
  ): Promise<SavedSession | null> {
    try {
      return await this.loadExact(id);
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }

      throw error;
    }
  }

  async list(): Promise<SessionSummary[]> {
    try {
      const entries = await readdir(this.sessionsDirectory, {
        withFileTypes: true,
      });
      const sessions: SessionSummary[] = [];

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) {
          continue;
        }

        try {
          const text = await readFile(
            join(this.sessionsDirectory, entry.name),
            "utf8",
          );
          const value: unknown = JSON.parse(text);

          if (isSavedSession(value)) {
            const normalized = normalizeSavedSession(value);

            sessions.push({
              id: normalized.id,
              title: normalized.title,
              createdAt: normalized.createdAt,
              savedAt: normalized.savedAt,
              model: normalized.model,
              messageCount: normalized.messages.length,
              totalTokens: normalized.usage.totalTokens,
            });
          }
        } catch {
          // Ignore incomplete or invalid session files.
        }
      }

      sessions.sort(function (left, right) {
        return right.savedAt.localeCompare(left.savedAt);
      });

      return sessions;
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }

      throw error;
    }
  }

  private getPath(id: string): string {
    const path = resolve(this.sessionsDirectory, `${id}.json`);
    const expectedParent = resolve(this.sessionsDirectory);

    if (dirname(path) !== expectedParent) {
      throw new Error("Invalid session ID.");
    }

    return path;
  }
}

export function createSessionId(): string {
  return randomUUID();
}

function normalizeSessionId(value?: string): string {
  if (!value) {
    return createSessionId();
  }

  const normalized = value
    .trim()
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/^[._-]+|[._-]+$/g, "")
    .slice(0, 100);

  if (!normalized) {
    throw new Error("Session ID must contain a letter or number.");
  }

  return normalized;
}

function isSavedSession(value: unknown): value is SavedSession {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const session = value as Record<string, unknown>;

  return (
    typeof session.id === "string" &&
    (
      session.title === undefined ||
      typeof session.title === "string"
    ) &&
    (
      session.createdAt === undefined ||
      typeof session.createdAt === "string"
    ) &&
    typeof session.savedAt === "string" &&
    typeof session.model === "string" &&
    Array.isArray(session.messages) &&
    typeof session.tools === "object" &&
    session.tools !== null &&
    (
      session.usage === undefined ||
      isTokenUsage(session.usage)
    )
  );
}

function normalizeSavedSession(
  session: SavedSession,
): SavedSession {
  const usage = session.usage || {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  return {
    ...session,
    title:
      session.title || makeSessionTitle(session.messages),
    createdAt: session.createdAt || session.savedAt,
    usage: {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens:
        usage.promptTokens + usage.completionTokens,
    },
  };
}

function makeSessionTitle(
  messages: SavedSession["messages"],
): string {
  for (const message of messages) {
    if (message.role !== "user") {
      continue;
    }

    const text = getMessageText(message);

    if (text) {
      return makeSessionTitleFromText(text);
    }
  }

  return "New session";
}

export function makeSessionTitleFromText(
  text: string,
): string {
  const normalized = text.trim().replaceAll(/\s+/g, " ");

  if (!normalized) {
    return "New session";
  }

  if (normalized.length <= 64) {
    return normalized;
  }

  return `${normalized.slice(0, 61)}...`;
}

function getMessageText(message: unknown): string {
  if (typeof message !== "object" || message === null) {
    return "";
  }

  const content = (message as { content?: unknown }).content;

  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map(function (part) {
      if (typeof part !== "object" || part === null) {
        return "";
      }

      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join(" ");
}

function isTokenUsage(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const usage = value as Record<string, unknown>;

  return (
    typeof usage.promptTokens === "number" &&
    typeof usage.completionTokens === "number" &&
    typeof usage.totalTokens === "number"
  );
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
