# Build Specification: Recreate MiniCoder

This document is a self-contained implementation prompt.

To rebuild a similar coding agent, copy this entire file into a capable coding
agent and ask it to implement the specification in a new empty directory.

---

## Instructions to the implementation agent

Build a small but complete terminal coding agent in TypeScript.

Keep the implementation explicit and beginner-friendly:

- Prefer normal functions, classes, arrays, maps, and `if` statements.
- Do not introduce a dependency injection framework.
- Do not introduce decorators, an event bus, a database, or a web server.
- Do not hide the agent loop behind a framework.
- Keep one clear responsibility per source file.
- Use descriptive names instead of clever abstractions.
- Use `.ts` and `.tsx` extensions in TypeScript source imports.
- Add offline tests. Tests must never call a live model.

Implement the project in the phases below. Run tests after every phase. Do not
skip validation at the end.

## 1. Target result

The finished program is a terminal coding agent named **MiniCoder**.

It must be able to:

1. Read a user prompt in a terminal UI.
2. Stream an answer from an OpenAI-compatible Chat Completions API.
3. Let the model call file and shell tools.
4. Feed tool results back to the model until it returns a final answer.
5. Track token usage and compact old context.
6. Ask for permission before shell commands.
7. Keep file access inside the project directory.
8. Save every conversation under a UUID.
9. Resume the latest session or pick an older session.
10. Render Markdown code, diffs, and shell output clearly.

This is an application-level permission system. It is not an operating-system
sandbox.

## 2. Technology choices

Use:

- Node.js 22 or newer
- TypeScript with strict mode
- ESM (`"type": "module"`)
- React
- Ink for the terminal UI
- OpenAI JavaScript SDK
- `diff` for unified diffs
- `cli-highlight` for terminal syntax highlighting
- Node's built-in test runner
- `tsx` for development
- `tsc-alias` after production compilation

Install the runtime dependencies:

```bash
npm install openai ink react diff cli-highlight
```

Install the development dependencies:

```bash
npm install -D typescript tsx tsc-alias @types/node @types/react
```

Required scripts:

```json
{
  "dev": "tsx src/index.tsx",
  "check": "tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit",
  "test": "node --import tsx --test test/*.test.ts",
  "build": "tsc -p tsconfig.json && tsc-alias -p tsconfig.json -f -fe .js",
  "verify": "npm run check && npm test && npm run build",
  "start": "node --enable-source-maps dist/index.js"
}
```

## 3. Environment configuration

Create `.env.example`:

```text
OPENAI_API_KEY=your-api-key
MODEL=your-model

# Optional:
# OPENAI_BASE_URL=https://example.com/v1
# MAX_CONTEXT_TOKENS=128000
```

The program must accept uppercase or lowercase variants of the API key, model,
and base URL variables.

Rules:

- Fail with a clear error when the API key is missing.
- Fail with a clear error when the model is missing.
- Default `MAX_CONTEXT_TOKENS` to `128000`.
- Never print the API key.
- Ignore `.env`, `.minicoder`, `dist`, and `node_modules` in Git.

## 4. Project structure

Create this structure:

```text
src/
├── index.tsx
├── config.ts
├── types.ts
├── prompt.ts
├── llm.ts
├── context.ts
├── permissions.ts
├── session.ts
├── agent.ts
├── tools/
│   ├── definitions.ts
│   ├── runner.ts
│   └── index.ts
└── ui/
    ├── App.tsx
    ├── Output.tsx
    └── Spinner.tsx
test/
├── agent.test.ts
├── context.test.ts
├── permissions.test.ts
├── session.test.ts
└── tools.test.ts
```

Use the `@tool` alias for `src/tools/index.ts`. Configure TypeScript to rewrite
relative `.ts` and `.tsx` imports to `.js` during production compilation.

## 5. Shared data types

Define these concepts in `src/types.ts`.

### Token usage

```ts
interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
```

### LLM reply

An LLM reply contains:

- streamed text joined into one string;
- zero or more function tool calls;
- token usage for that API request.

### Tool session state

Store:

- the tool runner's current working directory, relative to the project root;
- the original content of every file changed in this session.

The original content is `null` when the file did not exist before the agent
created it.

### Saved session

A saved session contains:

- UUID or custom ID;
- short title derived from the first user message;
- creation timestamp;
- update timestamp;
- model name;
- complete model message history;
- tool session state;
- accumulated token usage.

## 6. The central Agent Loop

The loop is the most important part of the project. Keep it visible inside one
`Agent.chat()` method.

Use this algorithm:

```text
append the new user message
compact context when needed

repeat up to 50 rounds:
    call the LLM with:
        system prompt
        saved conversation messages
        tool definitions

    append the assistant message

    if the assistant returned no tool calls:
        return the final assistant text

    execute the requested tools
    append one tool-result message for every tool call
    compact context when needed

return a clear "maximum rounds reached" message
```

More explicit pseudocode:

```ts
async function chat(userInput, callbacks, signal) {
  messages.push({ role: "user", content: userInput });
  await maybeCompress();

  for (let round = 0; round < 50; round += 1) {
    const reply = await llm.chat(
      [systemMessage, ...messages],
      toolDefinitions,
    );

    messages.push({
      role: "assistant",
      content: reply.content,
      tool_calls: reply.toolCalls,
    });

    if (reply.toolCalls.length === 0) {
      return reply.content;
    }

    const results = await executeToolCalls(reply.toolCalls);

    for (const result of results) {
      messages.push({
        role: "tool",
        tool_call_id: result.call.id,
        content: result.output,
      });
    }

    await maybeCompress();
  }
}
```

Important invariants:

- Every assistant tool call must receive a matching tool-result message.
- Tool results must be appended before the next LLM request.
- Invalid tool JSON becomes a normal error tool result; it must not crash the
  whole agent.
- Cancellation must produce a controlled cancellation result.
- Read-only tool calls may run in parallel.
- Write and shell calls must run in order.

Expose callbacks for:

- streamed tokens;
- status text;
- tool start;
- tool completion.

The UI uses these callbacks, but the `Agent` class must not import Ink or React.

## 7. LLM adapter

Implement `LanguageModel` as an interface so tests can use a fake model.

The real `Llm` class must:

1. Create the OpenAI client from API key and optional base URL.
2. Use streaming Chat Completions.
3. Enable parallel tool calls.
4. request streamed usage when the provider supports it.
5. Retry once without `stream_options` when a compatible provider rejects that
   option.
6. Join text deltas in order.
7. Reconstruct streamed tool calls by their delta index.
8. Accumulate prompt and completion tokens.
9. Retry transient connection, timeout, rate-limit, and server errors up to
   three attempts.
10. Support `AbortSignal`.

Use delays of approximately 1 second, then 2 seconds between retries.

Also implement `summarize(transcript)` using the same model without tools.

## 8. Tool definitions

Describe tools with JSON Schema in `src/tools/definitions.ts`.

Required tools:

### `list_files`

Input:

- optional glob `pattern`, default `**/*`.

Output:

- project-relative paths;
- sorted;
- maximum 300 entries.

### `read_file`

Input:

- `file_path`;
- optional one-based `offset`;
- optional `limit`.

Behavior:

- read UTF-8 text;
- include line numbers;
- default to 500 lines;
- maximum 2,000 lines;
- reject files larger than 5 MB.

### `search_text`

Input:

- `query`;
- optional file glob;
- optional regex mode;
- optional case sensitivity.

Behavior:

- search normal project text files;
- skip files larger than 1 MB;
- return `path:line: text`;
- stop after 200 matches.

### `write_file`

Input:

- `file_path`;
- complete `content`.

Behavior:

- create parent directories;
- remember the original file;
- write UTF-8;
- return a unified diff.

### `edit_file`

Input:

- `file_path`;
- exact `old_text`;
- `new_text`.

Behavior:

- require `old_text` to occur exactly once;
- return a useful error for zero or multiple matches;
- remember the original file;
- return a unified diff.

### `run_command`

Input:

- `command`.

Behavior:

- check hard safety rules before asking for permission;
- ask for permission;
- run in the tool runner's current directory;
- support a standalone `cd path` by updating runner state;
- timeout after 120 seconds;
- cap captured output;
- support cancellation;
- return stdout, stderr, and exit code.

### `task`

Input:

- focused `prompt`.

Behavior:

- create a new `Agent` with isolated conversation messages;
- reuse the same LLM adapter, tool runner, and project root;
- stop the sub-agent after 15 rounds;
- disable nested `task` calls;
- return the sub-agent's final answer as a tool result.

## 9. Tool runner safety

All file paths must remain inside the project root.

For every file operation:

1. Resolve the requested path from the project root.
2. Reject `..` escapes and absolute escapes.
3. Resolve existing symlinks.
4. Reject a symlink that resolves outside the project.
5. Reject `.env` and `.env.*` files.

Ignore these paths while listing and searching:

```text
node_modules/**
.git/**
dist/**
.minicoder/**
.env
.env.*
**/.env
**/.env.*
```

Hard-block obviously dangerous commands before permission is requested:

- recursive deletion of `/`, the home directory, or similarly broad targets;
- disk formatting and partitioning;
- writes to raw devices;
- shutdown and reboot;
- fork bombs;
- destructive `git reset --hard` and forced `git clean`;
- direct `.env` access.

Child commands must receive a copied environment with sensitive values removed.
Remove variables whose names indicate:

- API keys;
- tokens;
- secrets;
- passwords;
- credentials;
- private keys;
- common database connection URLs.

Keep normal variables such as `PATH`, `HOME`, and terminal settings.

## 10. Permission manager

Implement three actions:

```text
read
write
command
```

Default policy:

```text
read     allow
write    allow
command  ask
```

Answers:

```text
once
session
deny
```

`session` must remember only the exact normalized request. For a command, the
grant key includes:

- action;
- tool name;
- current working directory;
- complete normalized command text.

Do not persist grants to disk. Clear grants on new, reset, and resume.

## 11. Context manager

Use a simple token estimate:

```text
estimated tokens = JSON character count / 3
```

Implement three compression stages:

1. Above 50% of the configured context limit, shorten old large tool outputs.
2. Above 70%, ask the model to summarize old complete turns while keeping
   recent turns untouched.
3. Above 90%, create a local fallback summary if the context is still too
   large.

Never split an assistant tool call away from its matching tool-result messages.
Prefer splitting at a user-message boundary.

Add `/compact` to force this process manually.

## 12. Session store

Store sessions in:

```text
.minicoder/sessions/<id>.json
```

Requirements:

- Create new IDs with `crypto.randomUUID()`.
- Derive a title from the first user message.
- Write to a temporary file, then rename it for an atomic save.
- Preserve `createdAt` when updating an existing session.
- Sort the session list by newest `savedAt`.
- Load by exact ID.
- Also load by a unique ID prefix.
- Return a clear error for a missing or ambiguous prefix.
- Support loading the latest session.
- Accept older session files that do not have title, creation time, or usage.

Autosave after every attempted chat turn, including a controlled cancellation or
API error when useful conversation state exists.

On resume, restore:

- message history;
- model;
- token usage;
- working directory;
- changed-file tracking;
- visible user and assistant transcript.

Do not persist permission grants.

## 13. Terminal UI

Build the UI with Ink.

Header:

- MiniCoder name;
- current status;
- session title and short ID;
- model;
- `autosave on`;
- estimated context usage;
- accumulated API tokens;
- changed-file count.

Transcript:

- green user messages;
- cyan assistant messages;
- yellow tool results;
- blue informational messages;
- red errors;
- render completed messages with Ink's `Static` component so the terminal's
  native scrollbar, mouse wheel, and trackpad can review them during active
  work;
- keep the live status, active tools, streaming answer, and prompt in a bounded
  dynamic region shorter than the terminal viewport so repeated renders never
  clear scrollback;
- keep Up and Down assigned to input history rather than transcript scrolling.

Prompt:

- editable one-line input;
- cursor movement;
- input history;
- `Ctrl+U` clears input;
- `Ctrl+L` clears only the visible transcript;
- `Ctrl+C` cancels active work or exits while idle.

Slash menu:

- typing `/` shows available commands;
- continued typing filters commands;
- Up and Down select;
- Tab completes;
- Enter executes a complete command;
- Escape closes.

Permission card:

```text
[y] once   [a] session   [n] deny
```

Session picker:

- title;
- short ID;
- model;
- message count;
- token count;
- last saved time;
- Up and Down select;
- Enter resumes;
- Escape cancels.

Output rendering:

- highlight fenced Markdown code;
- color diff additions, deletions, and hunk headers;
- color shell warnings and errors;
- shorten only extremely large visible outputs.

Required slash commands:

```text
/help
/model [name]
/tokens
/compact
/diff
/save [id]
/sessions
/resume [id]
/new
/reset
/permissions [reset]
/clear
/exit
```

## 14. CLI behavior

Support:

```bash
minicoder
minicoder --continue
minicoder --resume
minicoder --resume <id-or-prefix>
minicoder --help
```

Semantics:

- no arguments starts a new UUID session;
- `--continue` resumes the most recently updated session;
- `--resume` opens the picker;
- `--resume <id-or-prefix>` restores one session;
- incompatible resume modes produce a clear error.

## 15. System prompt

Keep the system prompt short.

It should tell the model:

- it is a coding agent;
- the project root and current working directory;
- inspect before editing;
- use project-relative paths;
- keep changes focused;
- use exact unique text for edits;
- validate important changes;
- shell commands follow a permission policy;
- dangerous commands are blocked;
- use sub-agents only for bounded tasks;
- summarize changes and validation at the end.

Do not put the entire application specification in the system prompt.

## 16. Offline test plan

Use fake LLM replies. Never call a live API in tests.

### Agent tests

- user → tool call → tool result → final answer;
- streamed final text reaches the callback;
- token usage accumulates;
- independent read tools run concurrently;
- restoring a session restores model and usage.

### Context tests

- token estimate is positive;
- forced compaction summarizes old complete turns;
- large old tool output is shortened;
- recent messages remain intact.

### Permission tests

- reads and writes follow the default allow policy without prompting;
- commands ask;
- `session` remembers the exact command and cwd;
- a different command asks again;
- reset clears grants.

### Session tests

- model, messages, tools, and usage round-trip;
- an empty store lists no sessions;
- automatic IDs are UUIDs;
- a unique prefix loads;
- latest loads the newest session.

### Tool tests

- write and edit return diffs;
- changed files are tracked;
- `..` paths are rejected;
- `.env` is protected;
- symlinks cannot escape;
- destructive commands are blocked;
- standalone `cd` updates working directory;
- shell commands ask for permission;
- child commands cannot see a dummy `OPENAI_API_KEY`.

## 17. Recommended implementation order

Follow this order so the program stays runnable:

1. Initialize TypeScript, scripts, `.gitignore`, and `.env.example`.
2. Implement configuration and shared types.
3. Implement tool JSON schemas.
4. Implement permission policy.
5. Implement the file and shell tool runner.
6. Add tool runner tests.
7. Implement the streaming LLM adapter.
8. Implement the central `Agent.chat()` loop.
9. Add fake-model agent tests.
10. Implement context compression and tests.
11. Implement session storage and tests.
12. Implement the Ink UI and slash commands.
13. Implement CLI resume modes.
14. Add README documentation.
15. Run the complete validation.

Do not begin with the TUI. First make the agent loop work with a fake model.

## 18. Definition of done

The task is complete only when all of these are true:

- [ ] A new prompt can stream a final answer.
- [ ] The model can call all required tools.
- [ ] Tool results return to the model correctly.
- [ ] Read-only calls may run in parallel.
- [ ] Writes and commands remain ordered.
- [ ] Project path and symlink escapes are rejected.
- [ ] Secret files are protected.
- [ ] Shell commands show once/session/deny choices.
- [ ] Sensitive environment variables are removed from child commands.
- [ ] Context compression has all three stages.
- [ ] New sessions use UUIDs.
- [ ] Autosave writes atomically.
- [ ] Continue, picker resume, and ID-prefix resume work.
- [ ] Resuming restores transcript and token usage.
- [ ] Slash command suggestions work.
- [ ] Code, diff, and shell output are readable.
- [ ] `npm run check` passes.
- [ ] `npm test` passes without network access.
- [ ] `npm run build` passes.
- [ ] Compiled imports use `.js`, not `.ts`.
- [ ] README explains setup, commands, permissions, sessions, and architecture.

At the end, report:

1. files created;
2. features implemented;
3. validation commands and results;
4. any remaining limitation.
