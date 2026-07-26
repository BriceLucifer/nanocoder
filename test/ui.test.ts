import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createElement } from "react";
import { render } from "ink";
import {
  App,
  limitLiveDisplayText,
} from "../src/ui/App.tsx";
import type { SavedSession } from "../src/types.ts";

test("live output keeps its tail within a small row budget", function () {
  const text = [
    "first line",
    "second line",
    "third line",
    "last line 😀",
  ].join("\n");
  const result = limitLiveDisplayText(text, 40, 3);

  assert.match(result, /^\.\.\. earlier live output hidden/);
  assert.match(result, /last line 😀$/);
  assert.doesNotMatch(result, /first line/);
});

test("completed messages use scrollback without clearing it", async function () {
  const stdin = makeInputStream();
  const stdout = makeOutputStream(80, 24);
  const stderr = makeOutputStream(80, 24);
  let output = "";

  stdout.on("data", function (chunk: Buffer) {
    output += chunk.toString();
  });

  const instance = render(
    createElement(App, {
      config: {
        apiKey: "test-key",
        model: "test-model",
        baseUrl: undefined,
        maxContextTokens: 128_000,
        rootDirectory: process.cwd(),
      },
      initialSession: null,
      openSessionPicker: false,
    }),
    {
      stdin: stdin,
      stdout: stdout,
      stderr: stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      maxFps: 1_000,
    },
  );

  try {
    await typeText(instance, stdin, "/help");
    await sendInput(instance, stdin, "\r");

    assert.match(output, /COMMANDS/);
    assert.equal(
      output.includes("\u001B[3J"),
      false,
      "normal transcript updates must not clear terminal scrollback",
    );

    await typeText(instance, stdin, "/clear");
    await sendInput(instance, stdin, "\r");
    await typeText(instance, stdin, "/model");
    await sendInput(instance, stdin, "\r");

    assert.equal(
      countOccurrences(output, "\u001B[2J"),
      1,
      "only the explicit clear command should clear the visible screen",
    );
    assert.equal(
      output.includes("\u001B[3J"),
      false,
      "clearing the visible transcript must preserve scrollback",
    );
    assert.match(output.split("\u001B[2J").at(-1) || "", /MODEL/);
    assert.match(
      output.split("\u001B[2J").at(-1) || "",
      /test-model/,
    );
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
  }
});

test("resuming keeps the complete visible conversation", async function () {
  const stdin = makeInputStream();
  const stdout = makeOutputStream(80, 24);
  const stderr = makeOutputStream(80, 24);
  const messages: SavedSession["messages"] = [];
  let output = "";

  for (let index = 0; index < 30; index += 1) {
    messages.push({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `restored-message-${index}`,
    });
  }

  stdout.on("data", function (chunk: Buffer) {
    output += chunk.toString();
  });

  const session: SavedSession = {
    id: "restored-session",
    title: "Restored session",
    createdAt: "2026-01-01T00:00:00.000Z",
    savedAt: "2026-01-01T00:00:00.000Z",
    model: "test-model",
    messages: messages,
    tools: {
      cwd: ".",
      originalFiles: {},
    },
    usage: {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    },
  };
  const instance = render(
    createElement(App, {
      config: {
        apiKey: "test-key",
        model: "test-model",
        baseUrl: undefined,
        maxContextTokens: 128_000,
        rootDirectory: process.cwd(),
      },
      initialSession: session,
      openSessionPicker: false,
    }),
    {
      stdin: stdin,
      stdout: stdout,
      stderr: stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      maxFps: 1_000,
    },
  );

  try {
    await waitFor(function () {
      return output.includes("SESSION RESUMED");
    });

    assert.match(output, /restored-message-0/);
    assert.match(output, /restored-message-29/);
    assert.equal(output.includes("\u001B[3J"), false);
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
  }
});

type TestInput = NodeJS.ReadStream & {
  write(data: string): boolean;
};

function makeInputStream(): TestInput {
  const stream = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode(value: boolean): void;
    ref(): void;
    unref(): void;
  };

  stream.isTTY = true;
  stream.isRaw = false;
  stream.setRawMode = function (value: boolean) {
    stream.isRaw = value;
  };
  stream.ref = function () {};
  stream.unref = function () {};

  return stream as unknown as TestInput;
}

function makeOutputStream(
  columns: number,
  rows: number,
): NodeJS.WriteStream {
  const stream = new PassThrough();

  Object.defineProperties(stream, {
    isTTY: {
      value: true,
    },
    columns: {
      value: columns,
      writable: true,
    },
    rows: {
      value: rows,
      writable: true,
    },
  });

  return stream as unknown as NodeJS.WriteStream;
}

async function typeText(
  instance: ReturnType<typeof render>,
  stdin: TestInput,
  text: string,
): Promise<void> {
  for (const character of text) {
    await sendInput(instance, stdin, character);
  }
}

async function sendInput(
  instance: ReturnType<typeof render>,
  stdin: TestInput,
  input: string,
): Promise<void> {
  const rendered = instance.waitUntilRenderFlush();

  stdin.write(input);
  await rendered;
}

function countOccurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}

async function waitFor(
  condition: () => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) {
      return;
    }

    await new Promise(function (resolvePromise) {
      setTimeout(resolvePromise, 5);
    });
  }

  throw new Error("Timed out waiting for terminal output.");
}
