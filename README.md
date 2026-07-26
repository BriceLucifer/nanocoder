# NanoCoder

A small, complete coding agent written in TypeScript.

NanoCoder keeps the architecture readable while providing the parts needed for real coding sessions:

- Streaming model output
- Function tools and safe parallel reads
- File listing, reading, searching, writing, and editing
- Unified diffs and modified-file tracking
- A simple read/write/command permission policy
- Shell approval, session grants, timeout, cancellation, and safety checks
- API keys and other secrets removed from child-process environments
- Three-stage context compression
- Focused sub-agents with isolated conversation context
- Token usage and context size
- Saved sessions, autosave, startup resume, and an inline session picker
- Syntax-highlighted Markdown code, diffs, and command output
- Retry handling for transient API errors

## The agent loop

![NanoCoder Agent Loop](docs/assets/agent-loop.png)

The complete loop is intentionally visible in
[`Agent.chat()`](src/agent.ts):

1. The UI passes one user prompt to the agent.
2. The agent appends it to `messages`.
3. The context manager shortens old context when necessary.
4. The LLM streams either a final answer or function tool calls.
5. If there are tool calls, the runner executes them.
6. Every result is appended as a `tool` message with the matching call ID.
7. The agent calls the LLM again with the updated conversation.
8. When there are no more tool calls, the final answer is returned and the UI
   autosaves the session.

In simplified pseudocode:

```ts
messages.push(userMessage);

for (let round = 0; round < maxRounds; round += 1) {
  await compactIfNeeded();
  const reply = await llm.chat(messages, tools);
  messages.push(reply.assistantMessage);

  if (reply.toolCalls.length === 0) {
    return reply.content;
  }

  const results = await runTools(reply.toolCalls);
  messages.push(...results);
}
```

The key idea is small: a coding agent is a normal conversation loop with tools.
The model requests an action, normal TypeScript executes it, and the result goes
back into the next model request.

## Learn or rebuild it

If you are reading the source for the first time, use this order:

1. [`src/types.ts`](src/types.ts) — the data passed between modules.
2. [`src/tools/definitions.ts`](src/tools/definitions.ts) — tools visible to
   the model.
3. [`src/tools/runner.ts`](src/tools/runner.ts) — normal TypeScript tool
   implementations.
4. [`src/llm.ts`](src/llm.ts) — streaming text and reconstructing tool calls.
5. [`src/agent.ts`](src/agent.ts) — the central loop shown above.
6. [`src/context.ts`](src/context.ts) and
   [`src/session.ts`](src/session.ts) — long-running conversation state.
7. [`src/permissions.ts`](src/permissions.ts) — allow, ask, deny, and temporary
   grants.
8. [`src/ui/App.tsx`](src/ui/App.tsx) — terminal interaction after the core
   behavior is understood.

[`BUILD_SPEC.md`](BUILD_SPEC.md) is a self-contained, copyable implementation
task. Give that file to another coding agent in an empty directory to recreate
a project with approximately the same architecture and behavior. It specifies
the files, Agent Loop, tools, safety rules, sessions, TUI, tests, build order,
and definition of done.

The project deliberately favors visible code over extra abstraction. The tool
runner and TUI are longer files, but a learner can follow each operation without
first learning a plugin framework, dependency injection container, event bus,
or persistence library. A production team could split those files later; the
Agent Loop does not depend on that choice.

## Setup

Copy the example environment file:

```bash
cp .env.example .env
```

Set at least:

```text
OPENAI_API_KEY=your-api-key
MODEL=your-model
```

For an OpenAI-compatible provider, also set:

```text
OPENAI_BASE_URL=https://your-provider.example/v1
```

The optional context limit defaults to 128,000 estimated tokens:

```text
MAX_CONTEXT_TOKENS=128000
```

## Run

Development mode:

```bash
npm run dev
```

Resume the most recently updated session:

```bash
npm run dev -- --continue
```

Open the session picker at startup:

```bash
npm run dev -- --resume
```

Resume by full UUID, unique UUID prefix, or custom ID:

```bash
npm run dev -- --resume 8f61a2c4
```

Build and run the compiled application:

```bash
npm start
```

Command-line help:

```bash
npm run dev -- --help
```

## Commands

```text
/help                 Show commands
/model [name]         Show or change the model
/tokens               Show token and context usage
/compact              Summarize older context
/diff                 Show file changes from this session
/save [id]            Save the current session
/sessions             List saved sessions
/resume [id]          Open the picker or load a session
/new                  Start a new session
/reset                Start a new session
/permissions [reset]  Show policy or clear session grants
/clear                Clear the visible transcript
/exit                 Save and exit
```

In the session picker, use `Up` and `Down`, then press `Enter`. Press `Escape` to cancel.

Type `/` to open the command menu. Keep typing to filter it, use `Up` and `Down` to select a command, and press `Tab` to complete it. Press `Enter` when the command name is complete.

Keyboard shortcuts:

```text
Enter       Send
Up/Down     Recall input history
Left/Right  Move the input cursor
Wheel       Scroll completed conversation output
Trackpad    Scroll completed conversation output
Ctrl+U      Clear input
Ctrl+L      Clear the visible transcript
Ctrl+C      Cancel active work, or exit while idle
```

Completed messages are written to the terminal's native scrollback, so they
remain reviewable with the scrollbar, mouse wheel, or trackpad while the agent
continues working. The live status and streaming output stay in a bounded
region at the bottom of the terminal.

Every new chat gets a UUID immediately. Each chat turn automatically updates that session in `.nanocoder/sessions`. Saved data includes the transcript, model, working directory, modified-file tracking, title, timestamps, and token usage. Resuming restores the agent context and the visible user/assistant transcript.

`--continue` loads the most recently updated session. `/resume` and `--resume` open the picker, while an ID argument loads one session directly. A unique UUID prefix is enough.

## Permissions

The default policy is intentionally small:

```text
read     allow    Project files, except protected secret files
write    allow    Project files only, with changes tracked
command  ask      Prompt before running a shell command
```

For a command prompt, press `y` to allow it once, `a` to allow that exact command in the same working directory for the current runtime session, or `n` to deny it. Session grants are cleared by `/new`, `/reset`, `/permissions reset`, and resume.

Dangerous destructive commands and direct `.env` access are blocked before the prompt. Child commands do not inherit environment variables whose names look like API keys, tokens, secrets, passwords, credentials, or private keys.

This is an application permission layer, not an operating-system sandbox.

## Project structure

```text
BUILD_SPEC.md             Copyable implementation specification
docs/assets/
└── agent-loop.png        Beginner-oriented Agent Loop diagram
src/
├── index.tsx              CLI entry point
├── config.ts              Environment configuration
├── agent.ts               Agent loop and sub-agents
├── llm.ts                 Streaming API client and retries
├── context.ts             Context estimation and compression
├── session.ts             Session persistence
├── permissions.ts         Permission policy and session grants
├── prompt.ts              Dynamic system prompt
├── types.ts               Shared types
├── tools/
│   ├── definitions.ts     Tool schemas
│   ├── runner.ts          Tool implementations and safety
│   └── index.ts           Tool exports
└── ui/
    ├── App.tsx            Terminal interaction
    ├── Output.tsx         Code, diff, and shell rendering
    └── Spinner.tsx        Activity indicator
```

Source imports use `.ts` and `.tsx` extensions. TypeScript rewrites relative imports to `.js` during the production build. The `@tool` alias is rewritten by `tsc-alias`.

## Development

Run every local check:

```bash
npm run verify
```

Or run them separately:

```bash
npm run check
npm test
npm run build
```

Tests do not call a live model and do not consume API credit.
