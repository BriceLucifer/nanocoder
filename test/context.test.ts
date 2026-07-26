import assert from "node:assert/strict";
import test from "node:test";
import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import {
  ContextManager,
  estimateTokens,
} from "../src/context.ts";

test("estimateTokens returns a useful approximation", function () {
  const messages: ChatCompletionMessageParam[] = [
    {
      role: "user",
      content: "hello world",
    },
  ];

  assert.ok(estimateTokens(messages) > 0);
});

test("forced compaction summarizes old complete turns", async function () {
  const messages: ChatCompletionMessageParam[] = [];

  for (let index = 0; index < 8; index += 1) {
    messages.push({
      role: "user",
      content: `question ${index}`,
    });
    messages.push({
      role: "assistant",
      content: `answer ${index}`,
    });
  }

  const manager = new ContextManager(100_000);
  let transcript = "";

  const result = await manager.compress(
    messages,
    async function (value) {
      transcript = value;
      return "The user asked several questions and received answers.";
    },
    true,
  );

  assert.equal(result.changed, true);
  assert.match(result.description, /summarized/);
  assert.match(transcript, /question 0/);
  assert.equal(result.messages[0]?.role, "system");
  assert.ok(result.messages.length < messages.length);
});

test("large old tool outputs are trimmed", async function () {
  const messages: ChatCompletionMessageParam[] = [
    {
      role: "user",
      content: "inspect the project",
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: {
            name: "read_file",
            arguments: "{}",
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      content: "x".repeat(10_000),
    },
    {
      role: "assistant",
      content: "done",
    },
    {
      role: "user",
      content: "next",
    },
    {
      role: "assistant",
      content: "ready",
    },
    {
      role: "user",
      content: "one more",
    },
    {
      role: "assistant",
      content: "okay",
    },
  ];

  const manager = new ContextManager(1_000);
  const result = await manager.compress(
    messages,
    async function () {
      return "Previous inspection completed.";
    },
  );

  assert.equal(result.changed, true);
  assert.ok(result.afterTokens < result.beforeTokens);
});
