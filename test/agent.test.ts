import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  test,
} from "node:test";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { Agent } from "../src/agent.ts";
import type {
  LanguageModel,
  LlmChatOptions,
} from "../src/llm.ts";
import type {
  LlmReply,
  TokenUsage,
} from "../src/types.ts";
import { ToolRunner } from "../src/tools/index.ts";
import type {
  ToolResult,
  ToolRunOptions,
} from "../src/tools/index.ts";

const temporaryDirectories: string[] = [];

afterEach(async function () {
  await Promise.all(
    temporaryDirectories.splice(0).map(function (directory) {
      return rm(directory, {
        recursive: true,
        force: true,
      });
    }),
  );
});

test("the agent loops through a tool call and returns the final answer", async function () {
  const root = await makeTemporaryDirectory();
  const model = new FakeModel([
    {
      content: "",
      toolCalls: [
        {
          id: "write-1",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({
              file_path: "hello.ts",
              content: "export const hello = true;\n",
            }),
          },
        },
      ],
      usage: usage(20, 5),
    },
    {
      content: "Created hello.ts.",
      toolCalls: [],
      usage: usage(30, 6),
    },
  ]);
  const runner = new ToolRunner(root, async function () {
    return "once";
  });
  const agent = new Agent(model, runner, 128_000);
  const tools: string[] = [];
  let streamed = "";

  const answer = await agent.chat("Create hello.ts", {
    onToken: function (_token, completeText) {
      streamed = completeText;
    },
    onToolEnd: function (name) {
      tools.push(name);
    },
  });

  assert.equal(answer, "Created hello.ts.");
  assert.equal(streamed, "Created hello.ts.");
  assert.deepEqual(tools, ["write_file"]);
  assert.equal(
    await readFile(join(root, "hello.ts"), "utf8"),
    "export const hello = true;\n",
  );
  assert.equal(agent.getMessages().length, 4);
  assert.equal(agent.getStats().usage.totalTokens, 61);
});

test("independent read-only tool calls run in parallel", async function () {
  const root = await makeTemporaryDirectory();
  const model = new FakeModel([
    {
      content: "",
      toolCalls: [
        toolCall("read-1", "list_files", {
          pattern: "src/**/*.ts",
        }),
        toolCall("read-2", "search_text", {
          query: "TODO",
        }),
      ],
      usage: usage(10, 2),
    },
    {
      content: "Inspection complete.",
      toolCalls: [],
      usage: usage(12, 3),
    },
  ]);
  const runner = new ConcurrentRunner(root);
  const agent = new Agent(model, runner, 128_000);

  await agent.chat("Inspect the project");

  assert.equal(runner.maximumConcurrentRuns, 2);
});

test("restoring a session also restores its model and token usage", async function () {
  const root = await makeTemporaryDirectory();
  const model = new FakeModel([]);
  const runner = new ToolRunner(root, async function () {
    return "once";
  });
  const agent = new Agent(model, runner, 128_000);

  await agent.restore({
    id: "saved",
    title: "Previous work",
    createdAt: new Date().toISOString(),
    savedAt: new Date().toISOString(),
    model: "restored-model",
    messages: [
      {
        role: "user",
        content: "previous work",
      },
    ],
    tools: {
      cwd: ".",
      originalFiles: {},
    },
    usage: usage(80, 20),
  });

  assert.equal(agent.getModel(), "restored-model");
  assert.equal(agent.getStats().usage.totalTokens, 100);
  assert.equal(agent.getMessages().length, 1);
});

class ConcurrentRunner extends ToolRunner {
  activeRuns = 0;
  maximumConcurrentRuns = 0;

  constructor(root: string) {
    super(root, async function () {
      return "once";
    });
  }

  override async run(
    name: string,
    _args: Record<string, unknown>,
    _options: ToolRunOptions = {},
  ): Promise<ToolResult> {
    this.activeRuns += 1;
    this.maximumConcurrentRuns = Math.max(
      this.maximumConcurrentRuns,
      this.activeRuns,
    );

    await new Promise(function (resolvePromise) {
      setTimeout(resolvePromise, 20);
    });

    this.activeRuns -= 1;

    return {
      content: `${name} complete`,
      display: "plain",
      title: name,
      language: null,
      changedFile: null,
      exitCode: null,
    };
  }
}

class FakeModel implements LanguageModel {
  private replies: LlmReply[];
  private model = "fake-model";
  private usageValue = usage(0, 0);

  constructor(replies: LlmReply[]) {
    this.replies = replies;
  }

  async chat(
    _messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    options: LlmChatOptions = {},
  ): Promise<LlmReply> {
    const reply = this.replies.shift();

    if (!reply) {
      throw new Error("No fake reply remains.");
    }

    if (reply.content) {
      options.onToken?.(reply.content, reply.content);
    }

    this.usageValue = {
      promptTokens:
        this.usageValue.promptTokens +
        reply.usage.promptTokens,
      completionTokens:
        this.usageValue.completionTokens +
        reply.usage.completionTokens,
      totalTokens:
        this.usageValue.totalTokens +
        reply.usage.totalTokens,
    };

    return reply;
  }

  async summarize(): Promise<string> {
    return "summary";
  }

  getModel(): string {
    return this.model;
  }

  setModel(model: string): void {
    this.model = model;
  }

  getUsage(): TokenUsage {
    return this.usageValue;
  }

  setUsage(value: TokenUsage): void {
    this.usageValue = value;
  }

  resetUsage(): void {
    this.usageValue = usage(0, 0);
  }
}

function usage(
  promptTokens: number,
  completionTokens: number,
): TokenUsage {
  return {
    promptTokens: promptTokens,
    completionTokens: completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): LlmReply["toolCalls"][number] {
  return {
    id: id,
    type: "function",
    function: {
      name: name,
      arguments: JSON.stringify(args),
    },
  };
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(tmpdir(), "minicoder-agent-test-"),
  );

  temporaryDirectories.push(directory);
  return directory;
}
