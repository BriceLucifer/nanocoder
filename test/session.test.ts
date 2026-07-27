import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  test,
} from "node:test";
import { SessionStore } from "../src/session.ts";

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

test("sessions preserve messages, model, tool state, and token usage", async function () {
  const root = await makeTemporaryDirectory();
  const store = new SessionStore(root);

  const saved = await store.save(
    {
      model: "test-model",
      messages: [
        {
          role: "user",
          content: "hello",
        },
      ],
      tools: {
        cwd: ".",
        originalFiles: {
          "src/a.ts": null,
        },
      },
      usage: {
        promptTokens: 12,
        completionTokens: 8,
        totalTokens: 20,
      },
    },
    "my session",
  );

  const loaded = await store.load(saved.id);
  const sessions = await store.list();

  assert.equal(saved.id, "my-session");
  assert.equal(saved.title, "hello");
  assert.equal(saved.createdAt, loaded.createdAt);
  assert.equal(loaded.model, "test-model");
  assert.equal(loaded.messages.length, 1);
  assert.equal(loaded.usage.totalTokens, 20);
  assert.equal(loaded.tools.originalFiles["src/a.ts"], null);
  assert.equal(sessions[0]?.totalTokens, 20);
});

test("listing an empty session directory returns an empty array", async function () {
  const root = await makeTemporaryDirectory();
  const store = new SessionStore(root);

  assert.deepEqual(await store.list(), []);
});

test("automatic IDs are UUIDs and continue loads the latest session", async function () {
  const root = await makeTemporaryDirectory();
  const store = new SessionStore(root);
  const first = await store.save(sessionData("first task"));

  await new Promise(function (resolvePromise) {
    setTimeout(resolvePromise, 5);
  });

  const second = await store.save(sessionData("second task"));
  const byPrefix = await store.load(first.id.slice(0, 8));
  const latest = await store.loadLatest();

  assert.match(
    first.id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  assert.equal(byPrefix.id, first.id);
  assert.equal(latest?.id, second.id);
  assert.equal(latest?.title, "second task");
});

function sessionData(text: string) {
  return {
    model: "test-model",
    messages: [
      {
        role: "user" as const,
        content: text,
      },
    ],
    tools: {
      cwd: ".",
      originalFiles: {},
    },
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    },
  };
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(tmpdir(), "minicoder-session-test-"),
  );

  temporaryDirectories.push(directory);
  return directory;
}
