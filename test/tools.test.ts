import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  test,
} from "node:test";
import {
  ToolRunner,
  findCommandSafetyIssue,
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

test("write and edit tools return diffs and track the session", async function () {
  const root = await makeTemporaryDirectory();
  const runner = new ToolRunner(root, async function () {
    return "once";
  });

  const writeResult = await runner.run("write_file", {
    file_path: "src/example.ts",
    content: "export const value = 1;\n",
  });

  assert.equal(writeResult.display, "diff");
  assert.match(writeResult.content, /\+export const value = 1/);

  const editResult = await runner.run("edit_file", {
    file_path: "src/example.ts",
    old_text: "value = 1",
    new_text: "value = 2",
  });

  assert.match(editResult.content, /-export const value = 1/);
  assert.match(editResult.content, /\+export const value = 2/);

  const file = await readFile(
    join(root, "src", "example.ts"),
    "utf8",
  );
  const sessionDiff = await runner.getDiff();

  assert.equal(file, "export const value = 2;\n");
  assert.match(sessionDiff, /\+export const value = 2/);
  assert.equal(runner.getChangedFileCount(), 1);
});

test("tools keep file access inside the project and protect env files", async function () {
  const root = await makeTemporaryDirectory();
  const runner = new ToolRunner(root, async function () {
    return "once";
  });

  const outside = await runner.run("read_file", {
    file_path: "../secret.txt",
  });
  const env = await runner.run("read_file", {
    file_path: ".env",
  });

  assert.match(outside.content, /outside the project/);
  assert.match(env.content, /\.env files are protected/);
});

test("a symlink cannot escape the project boundary", async function () {
  const root = await makeTemporaryDirectory();
  const outside = await makeTemporaryDirectory();

  await writeFile(
    join(outside, "secret.txt"),
    "outside",
    "utf8",
  );
  await symlink(outside, join(root, "linked"), "dir");

  const runner = new ToolRunner(root, async function () {
    return "once";
  });
  const result = await runner.run("read_file", {
    file_path: "linked/secret.txt",
  });

  assert.match(result.content, /outside the project/);
});

test("dangerous and secret-reading commands are blocked", function () {
  assert.match(
    findCommandSafetyIssue("rm -rf /") || "",
    /recursively remove/,
  );
  assert.match(
    findCommandSafetyIssue("git reset --hard") || "",
    /discard project changes/,
  );
  assert.match(
    findCommandSafetyIssue("rm -rf /*") || "",
    /recursively remove/,
  );
  assert.match(
    findCommandSafetyIssue("git clean -xdf") || "",
    /discard project changes/,
  );
  assert.match(
    findCommandSafetyIssue("cat .env") || "",
    /environment secret/,
  );
  assert.match(
    findCommandSafetyIssue("source .env.local") || "",
    /environment secret/,
  );
  assert.equal(findCommandSafetyIssue("npm test"), null);
});

test("run_command asks for approval and remembers a standalone cd", async function () {
  const root = await makeTemporaryDirectory();
  await mkdir(join(root, "src"));

  const approvals: string[] = [];
  const runner = new ToolRunner(
    root,
    async function (request) {
      approvals.push(request.target);
      return "once";
    },
  );

  const cdResult = await runner.run("run_command", {
    command: "cd src",
  });
  const commandResult = await runner.run("run_command", {
    command: "node -e \"process.stdout.write(process.cwd())\"",
  });

  assert.equal(runner.getWorkingDirectory(), "src");
  assert.match(cdResult.content, /Working directory: src/);
  assert.match(commandResult.content, /src$/);
  assert.deepEqual(approvals, [
    "cd src",
    "node -e \"process.stdout.write(process.cwd())\"",
  ]);
});

test("run_command does not inherit API keys", async function () {
  const root = await makeTemporaryDirectory();
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "minicoder-test-secret";

  try {
    const runner = new ToolRunner(root, async function () {
      return "once";
    });
    const result = await runner.run("run_command", {
      command:
        "node -e \"process.stdout.write(process.env.OPENAI_API_KEY || 'clean')\"",
    });

    assert.equal(result.content, "clean");
  } finally {
    if (previous === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previous;
    }
  }
});

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(tmpdir(), "minicoder-test-"),
  );

  temporaryDirectories.push(directory);
  return directory;
}
