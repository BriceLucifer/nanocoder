import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PermissionManager,
} from "../src/permissions.ts";
import type {
  PermissionAnswer,
  PermissionRequest,
} from "../src/permissions.ts";

test("read and write follow the default policy without prompting", async function () {
  let prompts = 0;
  const permissions = new PermissionManager(
    async function () {
      prompts += 1;
      return "deny";
    },
  );

  assert.equal(
    await permissions.authorize(request("read", "read_file")),
    true,
  );
  assert.equal(
    await permissions.authorize(request("write", "write_file")),
    true,
  );
  assert.equal(prompts, 0);
});

test("a session answer remembers only the exact command and cwd", async function () {
  const answers: PermissionAnswer[] = [
    "session",
    "deny",
    "once",
  ];
  let prompts = 0;
  const permissions = new PermissionManager(
    async function () {
      prompts += 1;
      return answers.shift() || "deny";
    },
  );
  const npmTest = commandRequest("npm test", ".");

  assert.equal(await permissions.authorize(npmTest), true);
  assert.equal(await permissions.authorize(npmTest), true);
  assert.equal(prompts, 1);

  assert.equal(
    await permissions.authorize(
      commandRequest("npm run build", "."),
    ),
    false,
  );
  assert.equal(
    await permissions.authorize(
      commandRequest("npm test", "packages/app"),
    ),
    true,
  );
  assert.equal(prompts, 3);

  permissions.resetSession();
  assert.equal(
    permissions.getSummary().sessionGrants,
    0,
  );
});

function request(
  action: "read" | "write",
  name: string,
): PermissionRequest {
  return {
    action: action,
    name: name,
    target: "src/example.ts",
  };
}

function commandRequest(
  command: string,
  cwd: string,
): PermissionRequest {
  return {
    action: "command",
    name: "run_command",
    target: command,
    detail: cwd,
  };
}
