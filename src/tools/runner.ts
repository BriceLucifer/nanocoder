import { exec } from "node:child_process";
import {
  glob,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { createTwoFilesPatch } from "diff";
import {
  PermissionManager,
} from "../permissions.ts";
import type {
  PermissionRequest,
  PermissionSummary,
  RequestPermission,
} from "../permissions.ts";
import type { ToolSessionState } from "../types.ts";
import {
  CancelledError,
  isCancelledError,
} from "../types.ts";

export type ToolDisplay = "plain" | "code" | "diff" | "shell";

export interface ToolResult {
  content: string;
  display: ToolDisplay;
  title: string;
  language: string | null;
  changedFile: string | null;
  exitCode: number | null;
}

export interface ToolRunOptions {
  signal?: AbortSignal;
}

const ignoredPatterns = [
  "node_modules/**",
  ".git/**",
  "dist/**",
  ".nanocoder/**",
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
];

const parallelSafeTools = new Set([
  "list_files",
  "read_file",
  "search_text",
]);

export class ToolRunner {
  private rootDirectory: string;
  private currentDirectory: string;
  private permissions: PermissionManager;
  private originalFiles = new Map<string, string | null>();

  constructor(
    rootDirectory: string,
    requestPermission: RequestPermission,
  ) {
    this.rootDirectory = resolve(rootDirectory);
    this.currentDirectory = this.rootDirectory;
    this.permissions = new PermissionManager(
      requestPermission,
    );
  }

  async run(
    name: string,
    args: Record<string, unknown>,
    options: ToolRunOptions = {},
  ): Promise<ToolResult> {
    try {
      if (options.signal?.aborted) {
        throw new CancelledError();
      }

      const permissionRequest = getToolPermissionRequest(
        name,
        args,
      );

      if (
        permissionRequest &&
        !(await this.permissions.authorize(
          permissionRequest,
          options.signal,
        ))
      ) {
        return makeResult(
          `Permission denied for ${name}.`,
          "plain",
          name,
        );
      }

      if (name === "list_files") {
        return await this.listFiles(args);
      }

      if (name === "read_file") {
        return await this.readTextFile(args);
      }

      if (name === "search_text") {
        return await this.searchText(args);
      }

      if (name === "write_file") {
        return await this.writeTextFile(args);
      }

      if (name === "edit_file") {
        return await this.editTextFile(args);
      }

      if (name === "run_command") {
        return await this.runCommand(args, options.signal);
      }

      return makeResult(
        `Error: unknown tool "${name}".`,
        "plain",
        name,
      );
    } catch (error) {
      if (isCancelledError(error) || options.signal?.aborted) {
        return makeResult(
          "Cancelled by the user.",
          "plain",
          name,
        );
      }

      return makeResult(
        `Error: ${getErrorMessage(error)}`,
        "plain",
        name,
      );
    }
  }

  isParallelSafe(name: string): boolean {
    return parallelSafeTools.has(name);
  }

  getWorkingDirectory(): string {
    const path = relative(
      this.rootDirectory,
      this.currentDirectory,
    );

    return path || ".";
  }

  getRootDirectory(): string {
    return this.rootDirectory;
  }

  getChangedFileCount(): number {
    return this.originalFiles.size;
  }

  getState(): ToolSessionState {
    return {
      cwd: this.getWorkingDirectory(),
      originalFiles: Object.fromEntries(this.originalFiles),
    };
  }

  async restoreState(state: ToolSessionState): Promise<void> {
    this.permissions.resetSession();
    const directory = this.getSafePath(state.cwd || ".");
    await assertResolvedPathInsideProject(
      this.rootDirectory,
      directory,
    );
    const information = await stat(directory);

    if (!information.isDirectory()) {
      throw new Error("Saved working directory no longer exists.");
    }

    this.currentDirectory = directory;
    this.originalFiles = new Map(
      Object.entries(state.originalFiles || {}),
    );
  }

  resetState(): void {
    this.currentDirectory = this.rootDirectory;
    this.originalFiles.clear();
    this.permissions.resetSession();
  }

  resetPermissionGrants(): void {
    this.permissions.resetSession();
  }

  getPermissionSummary(): PermissionSummary {
    return this.permissions.getSummary();
  }

  async getDiff(): Promise<string> {
    const patches: string[] = [];

    for (const [filePath, original] of this.originalFiles) {
      const fullPath = this.getSafePath(filePath);
      await assertResolvedPathInsideProject(
        this.rootDirectory,
        fullPath,
        true,
      );
      const current = await readOptionalFile(fullPath);

      if (original === current) {
        continue;
      }

      patches.push(makeDiff(filePath, original, current));
    }

    return patches.join("\n") || "No file changes in this session.";
  }

  private async listFiles(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const pattern =
      getOptionalString(args, "pattern") || "**/*";
    const files: string[] = [];

    for await (const file of glob(pattern, {
      cwd: this.rootDirectory,
      exclude: ignoredPatterns,
    })) {
      files.push(file);

      if (files.length >= 300) {
        files.push("... file limit reached");
        break;
      }
    }

    files.sort();

    return makeResult(
      files.join("\n") || "No files found.",
      "plain",
      `list_files · ${pattern}`,
    );
  }

  private async readTextFile(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const filePath = getString(args, "file_path");
    const offset = clamp(
      getOptionalNumber(args, "offset") || 1,
      1,
      1_000_000,
    );
    const limit = clamp(
      getOptionalNumber(args, "limit") || 500,
      1,
      2_000,
    );
    const fullPath = this.getSafePath(filePath);
    await assertResolvedPathInsideProject(
      this.rootDirectory,
      fullPath,
    );
    const information = await stat(fullPath);

    if (!information.isFile()) {
      throw new Error(`${filePath} is not a file.`);
    }

    if (information.size > 5_000_000) {
      throw new Error(`${filePath} is larger than 5 MB.`);
    }

    const content = await readFile(fullPath, "utf8");
    const lines = content.split("\n");
    const start = offset - 1;
    const selected = lines.slice(start, start + limit);
    const numbered = selected.map(function (line, index) {
      return `${String(start + index + 1).padStart(5)}  ${line}`;
    });

    let output = numbered.join("\n") || "(empty file)";

    if (start + limit < lines.length) {
      output += `\n... ${lines.length - start - limit} more line(s)`;
    }

    return makeResult(
      output,
      "code",
      `read_file · ${filePath}`,
      languageFromPath(filePath),
    );
  }

  private async searchText(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const query = getString(args, "query");
    const pattern =
      getOptionalString(args, "pattern") || "**/*";
    const useRegex = getOptionalBoolean(args, "regex") || false;
    const caseSensitive =
      getOptionalBoolean(args, "case_sensitive") ?? true;
    const matcher = makeMatcher(
      query,
      useRegex,
      caseSensitive,
    );
    const matches: string[] = [];

    for await (const file of glob(pattern, {
      cwd: this.rootDirectory,
      exclude: ignoredPatterns,
    })) {
      const fullPath = this.getSafePath(file);

      try {
        await assertResolvedPathInsideProject(
          this.rootDirectory,
          fullPath,
        );
        const information = await stat(fullPath);

        if (
          !information.isFile() ||
          information.size > 1_000_000
        ) {
          continue;
        }

        const content = await readFile(fullPath, "utf8");
        const lines = content.split("\n");

        for (
          let lineIndex = 0;
          lineIndex < lines.length;
          lineIndex += 1
        ) {
          const line = lines[lineIndex] || "";

          if (matcher(line)) {
            matches.push(`${file}:${lineIndex + 1}: ${line}`);
          }

          if (matches.length >= 200) {
            matches.push("... match limit reached");

            return makeResult(
              matches.join("\n"),
              "code",
              `search_text · ${query}`,
            );
          }
        }
      } catch {
        // Ignore files that cannot be read as normal project files.
      }
    }

    return makeResult(
      matches.join("\n") || "No matches found.",
      "code",
      `search_text · ${query}`,
    );
  }

  private async writeTextFile(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const filePath = getString(args, "file_path");
    const content = getString(args, "content", true);
    const fullPath = this.getSafePath(filePath);
    await assertResolvedPathInsideProject(
      this.rootDirectory,
      fullPath,
      true,
    );
    const oldContent = await readOptionalFile(fullPath);

    this.rememberOriginal(filePath, oldContent);

    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");

    const patch = makeDiff(filePath, oldContent, content);

    return {
      content: `Wrote ${filePath}.\n\n${patch}`,
      display: "diff",
      title: `write_file · ${filePath}`,
      language: "diff",
      changedFile: filePath,
      exitCode: null,
    };
  }

  private async editTextFile(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const filePath = getString(args, "file_path");
    const oldText = getString(args, "old_text");
    const newText = getString(args, "new_text", true);
    const fullPath = this.getSafePath(filePath);
    await assertResolvedPathInsideProject(
      this.rootDirectory,
      fullPath,
    );
    const content = await readFile(fullPath, "utf8");
    const occurrences = countOccurrences(content, oldText);

    if (occurrences === 0) {
      return makeResult(
        `Error: old_text was not found in ${filePath}.`,
        "plain",
        `edit_file · ${filePath}`,
      );
    }

    if (occurrences > 1) {
      return makeResult(
        `Error: old_text appears ${occurrences} times. Include more surrounding text.`,
        "plain",
        `edit_file · ${filePath}`,
      );
    }

    const newContent = content.replace(oldText, newText);

    this.rememberOriginal(filePath, content);
    await writeFile(fullPath, newContent, "utf8");

    const patch = makeDiff(filePath, content, newContent);

    return {
      content: `Edited ${filePath}.\n\n${patch}`,
      display: "diff",
      title: `edit_file · ${filePath}`,
      language: "diff",
      changedFile: filePath,
      exitCode: null,
    };
  }

  private async runCommand(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const command = getString(args, "command");
    const safetyIssue = findCommandSafetyIssue(command);

    if (safetyIssue) {
      return makeResult(
        `Blocked: ${safetyIssue}`,
        "shell",
        "run_command",
      );
    }

    const cwd = this.getWorkingDirectory();
    const approved = await this.permissions.authorize(
      {
        action: "command",
        name: "run_command",
        target: command,
        detail: cwd,
      },
      signal,
    );

    if (!approved) {
      return makeResult(
        "Permission denied for this command.",
        "shell",
        `run_command · ${cwd}`,
      );
    }

    const cdTarget = parseCdCommand(command);

    if (cdTarget !== null) {
      const target = this.getSafePathFromCurrent(cdTarget);
      await assertResolvedPathInsideProject(
        this.rootDirectory,
        target,
      );
      const information = await stat(target);

      if (!information.isDirectory()) {
        throw new Error(`${cdTarget} is not a directory.`);
      }

      this.currentDirectory = target;

      return makeResult(
        `Working directory: ${this.getWorkingDirectory()}`,
        "shell",
        "run_command · cd",
        "shell",
        null,
        0,
      );
    }

    return await executeCommand(
      command,
      this.currentDirectory,
      signal,
    );
  }

  private rememberOriginal(
    filePath: string,
    content: string | null,
  ): void {
    if (!this.originalFiles.has(filePath)) {
      this.originalFiles.set(filePath, content);
    }
  }

  private getSafePath(filePath: string): string {
    return getSafePath(this.rootDirectory, filePath);
  }

  private getSafePathFromCurrent(filePath: string): string {
    const target = resolve(this.currentDirectory, filePath);
    const pathFromRoot = relative(this.rootDirectory, target);

    assertInsideProject(pathFromRoot);
    assertNoSecretPath(pathFromRoot);

    return target;
  }
}

export function findCommandSafetyIssue(
  command: string,
): string | null {
  const normalized = command.trim();

  const rules: Array<[RegExp, string]> = [
    [
      /(?:^|\s)rm\s+(?:-[^\s]*[rf][^\s]*\s+)*(?:\/(?:\*|\s|$)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/i,
      "refusing to recursively remove a broad system or home path.",
    ],
    [
      /\b(?:mkfs(?:\.\w+)?|fdisk|format)\b/i,
      "refusing to format or repartition a disk.",
    ],
    [
      /\bdd\b[\s\S]*\bof=\/dev\//i,
      "refusing to write directly to a device.",
    ],
    [
      /\bdiskutil\s+(?:erase|partition|zeroDisk)\b/i,
      "refusing to erase or repartition a disk.",
    ],
    [
      /\b(?:shutdown|reboot|halt|poweroff)\b/i,
      "refusing to stop or restart the computer.",
    ],
    [
      /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
      "refusing to run a fork bomb.",
    ],
    [
      /\bgit\s+(?:reset\s+--hard|clean\s+[^\n;]*-[a-z]*f[a-z]*)\b/i,
      "refusing to discard project changes destructively.",
    ],
    [
      /(?:^|[\s"'=;|&])(?:[^\s"';&|]*\/)?\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[\s"';&|])/i,
      "refusing to access an environment secret file.",
    ],
    [
      /\b(?:cat|sed|awk|grep|rg|head|tail|less|more|cp|mv)\b[^\n]*(?:\s|[\/])\.env(?:[.\s"'\/]|$)/i,
      "refusing to read or move an environment secret file.",
    ],
    [
      /(?:>|>>)\s*(?:[^\s]*[\/])?\.env(?:[.\s"'\/]|$)/i,
      "refusing to overwrite an environment secret file.",
    ],
  ];

  for (const [pattern, message] of rules) {
    if (pattern.test(normalized)) {
      return message;
    }
  }

  return null;
}

function executeCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return new Promise(function (resolvePromise) {
    exec(
      command,
      {
        cwd: cwd,
        timeout: 120_000,
        maxBuffer: 2_000_000,
        signal: signal,
        env: makeSafeCommandEnvironment(),
      },
      function (error, stdout, stderr) {
        let output = stdout;

        if (stderr) {
          output += `${output ? "\n" : ""}${stderr}`;
        }

        if (signal?.aborted) {
          output += `${output ? "\n" : ""}Command cancelled.`;
        } else if (error) {
          output +=
            `${output ? "\n" : ""}` +
            `[error] ${error.message}`;
        }

        output = trimCommandOutput(output.trim());

        const exitCode =
          error && typeof error.code === "number"
            ? error.code
            : error
              ? 1
              : 0;

        resolvePromise(
          makeResult(
            output || "(no output)",
            "shell",
            `run_command · exit ${exitCode}`,
            "shell",
            null,
            exitCode,
          ),
        );
      },
    );
  });
}

export function makeSafeCommandEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const safeEnvironment: NodeJS.ProcessEnv = {};

  for (const [name, value] of Object.entries(environment)) {
    if (
      value !== undefined &&
      !isSensitiveEnvironmentName(name)
    ) {
      safeEnvironment[name] = value;
    }
  }

  return safeEnvironment;
}

function isSensitiveEnvironmentName(name: string): boolean {
  if (
    /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY)(?:_|$)/i.test(
      name,
    )
  ) {
    return true;
  }

  return /^(?:AWS_ACCESS_KEY_ID|DATABASE_URL|DB_URL|REDIS_URL|MONGODB_URI|POSTGRES_URL)$/i.test(
    name,
  );
}

function getToolPermissionRequest(
  name: string,
  args: Record<string, unknown>,
): PermissionRequest | null {
  if (name === "run_command") {
    return null;
  }

  if (
    name === "list_files" ||
    name === "read_file" ||
    name === "search_text"
  ) {
    return {
      action: "read",
      name: name,
      target: getPermissionTarget(args),
    };
  }

  if (name === "write_file" || name === "edit_file") {
    return {
      action: "write",
      name: name,
      target: getPermissionTarget(args),
    };
  }

  return null;
}

function getPermissionTarget(
  args: Record<string, unknown>,
): string {
  const keys = [
    "file_path",
    "pattern",
    "query",
  ];

  for (const key of keys) {
    const value = args[key];

    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  return ".";
}

function makeResult(
  content: string,
  display: ToolDisplay,
  title: string,
  language: string | null = null,
  changedFile: string | null = null,
  exitCode: number | null = null,
): ToolResult {
  return {
    content: content,
    display: display,
    title: title,
    language: language,
    changedFile: changedFile,
    exitCode: exitCode,
  };
}

function makeMatcher(
  query: string,
  useRegex: boolean,
  caseSensitive: boolean,
): (line: string) => boolean {
  if (useRegex) {
    const expression = new RegExp(
      query,
      caseSensitive ? "" : "i",
    );

    return function (line: string): boolean {
      expression.lastIndex = 0;
      return expression.test(line);
    };
  }

  const expected = caseSensitive ? query : query.toLowerCase();

  return function (line: string): boolean {
    const candidate = caseSensitive ? line : line.toLowerCase();
    return candidate.includes(expected);
  };
}

function makeDiff(
  filePath: string,
  oldContent: string | null,
  newContent: string | null,
): string {
  return createTwoFilesPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    oldContent || "",
    newContent || "",
    oldContent === null ? "new file" : "",
    newContent === null ? "deleted file" : "",
    { context: 3 },
  ).trim();
}

function getSafePath(
  rootDirectory: string,
  filePath: string,
): string {
  const fullPath = resolve(rootDirectory, filePath);
  const pathFromRoot = relative(rootDirectory, fullPath);

  assertInsideProject(pathFromRoot);
  assertNoSecretPath(pathFromRoot);

  return fullPath;
}

function assertInsideProject(pathFromRoot: string): void {
  if (
    pathFromRoot.startsWith(`..${sep}`) ||
    pathFromRoot === ".." ||
    isAbsolute(pathFromRoot)
  ) {
    throw new Error("The path is outside the project directory.");
  }
}

function assertNoSecretPath(pathFromRoot: string): void {
  const parts = pathFromRoot.split(sep);
  const containsSecretFile = parts.some(function (part) {
    return part === ".env" || part.startsWith(".env.");
  });

  if (containsSecretFile) {
    throw new Error(".env files are protected.");
  }
}

async function assertResolvedPathInsideProject(
  rootDirectory: string,
  targetPath: string,
  allowMissing = false,
): Promise<void> {
  const resolvedRoot = await realpath(rootDirectory);
  let pathToCheck = targetPath;

  while (true) {
    try {
      const resolvedTarget = await realpath(pathToCheck);
      const pathFromRoot = relative(
        resolvedRoot,
        resolvedTarget,
      );

      assertInsideProject(pathFromRoot);
      assertNoSecretPath(pathFromRoot);
      return;
    } catch (error) {
      if (
        !allowMissing ||
        !isMissingFileError(error)
      ) {
        throw error;
      }

      const parent = dirname(pathToCheck);

      if (parent === pathToCheck) {
        throw new Error(
          "Could not find a safe parent directory.",
        );
      }

      pathToCheck = parent;
    }
  }
}

function parseCdCommand(command: string): string | null {
  const match = command.trim().match(/^cd(?:\s+(.+))?$/);

  if (!match) {
    return null;
  }

  const rawTarget = (match[1] || ".").trim();

  if (
    (rawTarget.startsWith("\"") && rawTarget.endsWith("\"")) ||
    (rawTarget.startsWith("'") && rawTarget.endsWith("'"))
  ) {
    return rawTarget.slice(1, -1);
  }

  return rawTarget;
}

function languageFromPath(filePath: string): string | null {
  const extension = extname(filePath).slice(1).toLowerCase();
  const aliases: Record<string, string> = {
    cjs: "javascript",
    h: "c",
    hpp: "cpp",
    js: "javascript",
    json: "json",
    jsx: "javascript",
    md: "markdown",
    mjs: "javascript",
    py: "python",
    rb: "ruby",
    rs: "rust",
    sh: "shell",
    ts: "typescript",
    tsx: "typescript",
    yml: "yaml",
  };

  return aliases[extension] || extension || null;
}

function countOccurrences(
  content: string,
  expected: string,
): number {
  let count = 0;
  let index = 0;

  while (true) {
    const found = content.indexOf(expected, index);

    if (found === -1) {
      return count;
    }

    count += 1;
    index = found + expected.length;
  }
}

async function readOptionalFile(
  path: string,
): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }

    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function trimCommandOutput(output: string): string {
  if (output.length <= 30_000) {
    return output;
  }

  return (
    output.slice(0, 20_000) +
    "\n... output truncated ...\n" +
    output.slice(-5_000)
  );
}

function getString(
  args: Record<string, unknown>,
  name: string,
  allowEmpty = false,
): string {
  const value = args[name];

  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }

  if (!allowEmpty && value.length === 0) {
    throw new Error(`${name} cannot be empty.`);
  }

  return value;
}

function getOptionalString(
  args: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = args[name];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }

  return value;
}

function getOptionalNumber(
  args: Record<string, unknown>,
  name: string,
): number | undefined {
  const value = args[name];

  if (value === undefined) {
    return undefined;
  }

  if (
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    throw new Error(`${name} must be a finite number.`);
  }

  return value;
}

function getOptionalBoolean(
  args: Record<string, unknown>,
  name: string,
): boolean | undefined {
  const value = args[name];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean.`);
  }

  return value;
}

function clamp(
  value: number,
  minimum: number,
  maximum: number,
): number {
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
