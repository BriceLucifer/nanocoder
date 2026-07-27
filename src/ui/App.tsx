import {
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Box,
  Static,
  Text,
  useApp,
  useInput,
  useStdout,
  useWindowSize,
} from "ink";
import { Agent } from "../agent.ts";
import type {
  AgentCallbacks,
  AgentStats,
} from "../agent.ts";
import type { AppConfig } from "../config.ts";
import { Llm } from "../llm.ts";
import {
  SessionStore,
  createSessionId,
  makeSessionTitleFromText,
} from "../session.ts";
import {
  isCancelledError,
} from "../types.ts";
import type {
  SavedSession,
  SessionSummary,
} from "../types.ts";
import {
  ToolRunner,
} from "@tool";
import type {
  PermissionAnswer,
  PermissionRequest,
  RequestPermission,
  ToolDisplay,
  ToolResult,
} from "@tool";
import { Output } from "./Output.tsx";
import { Spinner } from "./Spinner.tsx";

interface AppProps {
  config: AppConfig;
  initialSession: SavedSession | null;
  openSessionPicker: boolean;
}

interface UiMessage {
  id: number;
  kind: "user" | "assistant" | "tool" | "info" | "error";
  title: string;
  text: string;
  display: ToolDisplay | "markdown";
  language: string | null;
}

interface VisibleTranscript {
  version: number;
  messages: UiMessage[];
}

type PendingApproval = PermissionRequest;

interface ActiveTool {
  id: string;
  name: string;
  detail: string;
}

interface Runtime {
  agent: Agent;
  runner: ToolRunner;
  sessions: SessionStore;
}

interface SessionPicker {
  sessions: SessionSummary[];
  index: number;
}

interface SlashCommand {
  name: string;
  argument: string;
  description: string;
}

const slashCommands: SlashCommand[] = [
  {
    name: "/help",
    argument: "",
    description: "Show commands",
  },
  {
    name: "/model",
    argument: "[name]",
    description: "Show or change the model",
  },
  {
    name: "/tokens",
    argument: "",
    description: "Show token and context usage",
  },
  {
    name: "/compact",
    argument: "",
    description: "Summarize older context",
  },
  {
    name: "/diff",
    argument: "",
    description: "Show file changes from this session",
  },
  {
    name: "/save",
    argument: "[id]",
    description: "Save the current session",
  },
  {
    name: "/sessions",
    argument: "",
    description: "List saved sessions",
  },
  {
    name: "/resume",
    argument: "[id]",
    description: "Pick or load a saved session",
  },
  {
    name: "/new",
    argument: "",
    description: "Start a new session",
  },
  {
    name: "/reset",
    argument: "",
    description: "Start a new session",
  },
  {
    name: "/permissions",
    argument: "[reset]",
    description: "Show policy or clear session grants",
  },
  {
    name: "/clear",
    argument: "",
    description: "Clear the visible transcript",
  },
  {
    name: "/exit",
    argument: "",
    description: "Save and exit MiniCoder",
  },
];

const helpText =
  slashCommands
    .map(function (command) {
      const usage = `${command.name}${
        command.argument ? ` ${command.argument}` : ""
      }`;

      return `${usage.padEnd(22)}${command.description}`;
    })
    .join("\n") +
  "\n\nCtrl+C cancels active work. Ctrl+U clears the input. Up/Down recalls input history." +
  "\nUse the terminal scrollbar, mouse wheel, or trackpad to review completed output.";

const clearVisibleTerminalEscape = "\u001B[2J\u001B[H";

export function App(props: AppProps) {
  const { exit } = useApp();
  const terminal = useStdout();
  const windowSize = useWindowSize();
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [transcript, setTranscript] =
    useState<VisibleTranscript>({
      version: 0,
      messages: [],
    });
  const [streamingText, setStreamingText] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("Ready");
  const [activeTools, setActiveTools] = useState<ActiveTool[]>([]);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApproval | null>(null);
  const [model, setModel] = useState(props.config.model);
  const [sessionId, setSessionId] = useState(function () {
    return props.initialSession?.id || createSessionId();
  });
  const [sessionTitle, setSessionTitle] = useState(
    props.initialSession?.title || "New session",
  );
  const [sessionPicker, setSessionPicker] =
    useState<SessionPicker | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [stats, setStats] = useState<AgentStats>({
    contextTokens: 1,
    maxContextTokens: props.config.maxContextTokens,
    messageCount: 0,
    changedFileCount: 0,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    },
  });

  const nextMessageId = useRef(1);
  const approvalAnswer =
    useRef<
      ((answer: PermissionAnswer) => void) | null
    >(null);
  const currentController = useRef<AbortController | null>(null);
  const inputHistory = useRef<string[]>([]);
  const historyIndex = useRef(0);
  const runtimeReference = useRef<Runtime | null>(null);

  const requestPermission: RequestPermission = function (
    request,
    signal,
  ) {
    return new Promise<PermissionAnswer>(function (
      resolvePromise,
    ) {
      approvalAnswer.current?.("deny");

      let settled = false;

      function finish(answer: PermissionAnswer): void {
        if (settled) {
          return;
        }

        settled = true;
        signal?.removeEventListener("abort", cancel);

        if (approvalAnswer.current === finish) {
          approvalAnswer.current = null;
          setPendingApproval(null);
        }

        resolvePromise(answer);
      }

      function cancel(): void {
        finish("deny");
      }

      approvalAnswer.current = finish;
      setPendingApproval(request);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  };

  if (runtimeReference.current === null) {
    const llm = new Llm(
      props.config.apiKey,
      props.config.model,
      props.config.baseUrl,
    );
    const runner = new ToolRunner(
      props.config.rootDirectory,
      requestPermission,
    );

    runtimeReference.current = {
      agent: new Agent(
        llm,
        runner,
        props.config.maxContextTokens,
      ),
      runner: runner,
      sessions: new SessionStore(
        props.config.rootDirectory,
      ),
    };
  }

  const runtime = runtimeReference.current;
  const liveStreamingText = limitLiveDisplayText(
    streamingText,
    windowSize.columns,
    Math.max(2, windowSize.rows - 14),
  );
  const slashSuggestions = getSlashSuggestions(input);
  const selectedSlashIndex = Math.min(
    slashIndex,
    Math.max(0, slashSuggestions.length - 1),
  );

  useEffect(
    function () {
      let active = true;

      if (!props.initialSession) {
        if (props.openSessionPicker) {
          void openSessionPicker().catch(function (error) {
            if (active) {
              addMessage(
                "error",
                "SESSION",
                getErrorMessage(error),
              );
            }
          });
        }

        return function () {
          active = false;
        };
      }

      void runtime.agent
        .restore(props.initialSession)
        .then(function () {
          if (!active) {
            return;
          }

          setSessionId(props.initialSession!.id);
          setSessionTitle(props.initialSession!.title);
          setModel(props.initialSession!.model);
          setStats(runtime.agent.getStats());
          replaceTranscriptFromSession(
            props.initialSession!,
          );
        })
        .catch(function (error) {
          if (active) {
            addMessage("error", "ERROR", getErrorMessage(error));
          }
        });

      return function () {
        active = false;
      };
    },
    [],
  );

  function addMessage(
    kind: UiMessage["kind"],
    title: string,
    text: string,
    display: UiMessage["display"] = "plain",
    language: string | null = null,
  ): void {
    const message: UiMessage = {
      id: nextMessageId.current,
      kind: kind,
      title: title,
      text: limitDisplayText(text),
      display: display,
      language: language,
    };

    nextMessageId.current += 1;
    setTranscript(function (oldTranscript) {
      return {
        ...oldTranscript,
        messages: [...oldTranscript.messages, message],
      };
    });
  }

  function replaceVisibleTranscript(
    nextMessages: UiMessage[],
  ): void {
    if (terminal.stdout.isTTY) {
      terminal.write(clearVisibleTerminalEscape);
    }

    setTranscript(function (oldTranscript) {
      return {
        version: oldTranscript.version + 1,
        messages: nextMessages,
      };
    });
  }

  function replaceTranscriptFromSession(
    session: SavedSession,
  ): void {
    const restored = session.messages
      .flatMap(function (message) {
        if (
          message.role !== "user" &&
          message.role !== "assistant"
        ) {
          return [];
        }

        const text = getMessageContentText(message);

        if (!text) {
          return [];
        }

        return [
          {
            kind:
              message.role === "user"
                ? "user"
                : "assistant",
            title:
              message.role === "user"
                ? "YOU"
                : "NANO",
            text: limitDisplayText(text),
            display:
              message.role === "assistant"
                ? "markdown"
                : "plain",
            language: null,
          } satisfies Omit<UiMessage, "id">,
        ];
      })
      .map(function (message) {
        const restoredMessage: UiMessage = {
          id: nextMessageId.current,
          ...message,
        };

        nextMessageId.current += 1;
        return restoredMessage;
      });

    restored.push({
      id: nextMessageId.current,
      kind: "info",
      title: "SESSION RESUMED",
      text:
        `${shortSessionId(session.id)} · ` +
        `${session.messages.length} messages · ` +
        `${formatCompact(session.usage.totalTokens)} tokens`,
      display: "plain",
      language: null,
    });
    nextMessageId.current += 1;
    replaceVisibleTranscript(restored);
  }

  function refreshStats(): void {
    setStats(runtime.agent.getStats());
    setModel(runtime.agent.getModel());
  }

  async function saveCurrentSession(
    id: string,
  ): Promise<SavedSession> {
    const currentStats = runtime.agent.getStats();

    return await runtime.sessions.save(
      {
        model: runtime.agent.getModel(),
        messages: runtime.agent.getMessages(),
        tools: runtime.agent.getToolState(),
        usage: currentStats.usage,
      },
      id,
    );
  }

  async function autosaveCurrentSession(): Promise<void> {
    if (runtime.agent.getStats().messageCount === 0) {
      return;
    }

    try {
      const saved = await saveCurrentSession(sessionId);
      setSessionId(saved.id);
      setSessionTitle(saved.title);
    } catch (error) {
      addMessage(
        "error",
        "AUTOSAVE",
        getErrorMessage(error),
      );
    }
  }

  function answerPermission(answer: PermissionAnswer): void {
    const sendAnswer = approvalAnswer.current;

    if (sendAnswer) {
      sendAnswer(answer);
    }
  }

  function rememberInput(text: string): void {
    const history = inputHistory.current;

    if (history[history.length - 1] !== text) {
      history.push(text);
    }

    if (history.length > 100) {
      history.shift();
    }

    historyIndex.current = history.length;
  }

  async function submitInput(): Promise<void> {
    const userInput = input.trim();

    if (!userInput || busy) {
      return;
    }

    setInput("");
    setCursor(0);
    setSlashIndex(0);
    rememberInput(userInput);

    if (userInput.startsWith("/")) {
      await runSlashCommand(userInput);
      return;
    }

    if (runtime.agent.getStats().messageCount === 0) {
      setSessionTitle(makeSessionTitleFromText(userInput));
    }

    addMessage("user", "YOU", userInput);
    await runAgent(userInput);
  }

  async function runAgent(userInput: string): Promise<void> {
    const controller = new AbortController();

    currentController.current = controller;
    setBusy(true);
    setStatus("Thinking");
    setStreamingText("");

    const callbacks: AgentCallbacks = {
      onToken: function (_token, completeText) {
        setStreamingText(completeText);
      },
      onStatus: function (nextStatus) {
        setStatus(nextStatus);
      },
      onToolStart: function (name, args, id) {
        setStreamingText("");
        setActiveTools(function (oldTools) {
          return [
            ...oldTools.filter((tool) => tool.id !== id),
            {
              id: id,
              name: name,
              detail: getToolDetail(args),
            },
          ];
        });
      },
      onToolEnd: function (name, result, id) {
        setActiveTools(function (oldTools) {
          return oldTools.filter((tool) => tool.id !== id);
        });
        addToolMessage(name, result);
        refreshStats();
      },
    };

    try {
      const answer = await runtime.agent.chat(
        userInput,
        callbacks,
        controller.signal,
      );

      setStreamingText("");
      addMessage(
        "assistant",
        "NANO",
        answer,
        "markdown",
      );
    } catch (error) {
      setStreamingText("");

      if (isCancelledError(error)) {
        addMessage("info", "CANCELLED", "Active work was cancelled.");
      } else {
        addMessage("error", "ERROR", getErrorMessage(error));
      }
    } finally {
      answerPermission("deny");
      currentController.current = null;
      setActiveTools([]);
      refreshStats();

      if (runtime.agent.getStats().messageCount > 0) {
        setStatus("Saving session");
        await autosaveCurrentSession();
      }

      setBusy(false);
      setStatus("Ready");
    }
  }

  function addToolMessage(
    name: string,
    result: ToolResult,
  ): void {
    const title =
      name.startsWith("task/")
        ? name.toUpperCase()
        : result.title.toUpperCase();

    addMessage(
      "tool",
      title,
      result.content,
      result.display,
      result.language,
    );
  }

  async function runSlashCommand(commandLine: string): Promise<void> {
    const [command = "", ...argumentParts] =
      commandLine.split(/\s+/);
    const argument = argumentParts.join(" ").trim();

    try {
      if (command === "/exit") {
        await autosaveCurrentSession();
        exit();
        return;
      }

      if (command === "/help") {
        addMessage("info", "COMMANDS", helpText);
        return;
      }

      if (command === "/clear") {
        replaceVisibleTranscript([]);
        return;
      }

      if (command === "/reset" || command === "/new") {
        runtime.agent.reset();
        replaceVisibleTranscript([]);
        const nextSessionId = createSessionId();

        setSessionId(nextSessionId);
        setSessionTitle("New session");
        setSessionPicker(null);
        addMessage(
          "info",
          "NEW SESSION",
          `Started ${shortSessionId(nextSessionId)}.`,
        );
        refreshStats();
        return;
      }

      if (command === "/permissions") {
        if (argument === "reset") {
          runtime.runner.resetPermissionGrants();
        } else if (argument) {
          throw new Error(
            "Use /permissions or /permissions reset.",
          );
        }

        const permissionState =
          runtime.runner.getPermissionSummary();

        addMessage(
          "info",
          "PERMISSIONS",
          [
            `Read project files: ${permissionState.policy.read}`,
            `Write project files: ${permissionState.policy.write}`,
            `Run shell commands: ${permissionState.policy.command}`,
            `Session command grants: ${permissionState.sessionGrants}`,
            "Dangerous commands and .env access are always blocked.",
          ].join("\n"),
        );
        return;
      }

      if (command === "/model") {
        if (!argument) {
          addMessage(
            "info",
            "MODEL",
            runtime.agent.getModel(),
          );
          return;
        }

        runtime.agent.setModel(argument);
        setModel(argument);
        addMessage(
          "info",
          "MODEL",
          `Now using ${argument}.`,
        );
        return;
      }

      if (command === "/tokens") {
        refreshStats();
        const current = runtime.agent.getStats();

        addMessage(
          "info",
          "TOKENS",
          [
            `Context: ${formatNumber(current.contextTokens)} / ${formatNumber(current.maxContextTokens)}`,
            `Prompt: ${formatNumber(current.usage.promptTokens)}`,
            `Completion: ${formatNumber(current.usage.completionTokens)}`,
            `Total API usage: ${formatNumber(current.usage.totalTokens)}`,
          ].join("\n"),
        );
        return;
      }

      if (command === "/compact") {
        await runBusyCommand(
          "Compacting context",
          async function (signal) {
            const result = await runtime.agent.compact(signal);
            addMessage("info", "COMPACT", result);
          },
        );
        return;
      }

      if (command === "/diff") {
        const diff = await runtime.agent.getDiff();
        addMessage(
          "tool",
          "SESSION DIFF",
          diff,
          diff.startsWith("No file") ? "plain" : "diff",
          "diff",
        );
        return;
      }

      if (command === "/save") {
        const requestedId = argument || sessionId;
        const saved = await saveCurrentSession(requestedId);

        setSessionId(saved.id);
        setSessionTitle(saved.title);
        addMessage(
          "info",
          "SESSION",
          `Saved ${saved.id}.`,
        );
        return;
      }

      if (command === "/sessions") {
        const sessions = await runtime.sessions.list();

        addMessage(
          "info",
          "SESSIONS",
          sessions.length === 0
            ? "No saved sessions."
            : sessions
                .slice(0, 20)
                .map(function (session) {
                  const date = new Date(
                    session.savedAt,
                  ).toLocaleString();

                  return (
                    `${session.id} · ${session.title} · ` +
                    `${session.model} · ` +
                    `${session.messageCount} messages · ` +
                    `${formatCompact(session.totalTokens)} tokens · ${date}`
                  );
                })
                .join("\n"),
        );
        return;
      }

      if (command === "/resume") {
        if (!argument) {
          await openSessionPicker();
          return;
        }

        await resumeSession(argument);
        return;
      }

      addMessage(
        "error",
        "UNKNOWN COMMAND",
        `Unknown command: ${command}. Use /help.`,
      );
    } catch (error) {
      addMessage("error", "ERROR", getErrorMessage(error));
      setBusy(false);
      setStatus("Ready");
      currentController.current = null;
    }
  }

  async function runBusyCommand(
    label: string,
    action: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();

    currentController.current = controller;
    setBusy(true);
    setStatus(label);

    try {
      await action(controller.signal);
    } catch (error) {
      if (isCancelledError(error)) {
        addMessage("info", "CANCELLED", "Operation cancelled.");
      } else {
        addMessage("error", "ERROR", getErrorMessage(error));
      }
    } finally {
      currentController.current = null;
      setBusy(false);
      setStatus("Ready");
      refreshStats();
    }
  }

  async function openSessionPicker(): Promise<void> {
    const sessions = await runtime.sessions.list();

    if (sessions.length === 0) {
      addMessage(
        "info",
        "SESSIONS",
        "No saved sessions yet.",
      );
      setSessionPicker(null);
      setStatus("Ready");
      return;
    }

    const currentIndex = sessions.findIndex(function (
      session,
    ) {
      return session.id === sessionId;
    });

    setSessionPicker({
      sessions: sessions,
      index: currentIndex >= 0 ? currentIndex : 0,
    });
    setStatus("Select session");
  }

  async function resumeSession(id: string): Promise<void> {
    setBusy(true);
    setStatus("Loading session");

    try {
      const saved = await runtime.sessions.load(id);

      await runtime.agent.restore(saved);
      setSessionId(saved.id);
      setSessionTitle(saved.title);
      setModel(saved.model);
      replaceTranscriptFromSession(saved);
      refreshStats();
    } finally {
      setSessionPicker(null);
      setBusy(false);
      setStatus("Ready");
    }
  }

  useInput(function (pressedKey, key) {
    if (key.ctrl && pressedKey === "c") {
      if (busy || pendingApproval !== null) {
        answerPermission("deny");
        currentController.current?.abort();
      } else {
        exit();
      }

      return;
    }

    if (pendingApproval !== null) {
      if (pressedKey.toLowerCase() === "y") {
        answerPermission("once");
      } else if (pressedKey.toLowerCase() === "a") {
        answerPermission("session");
      } else if (
        pressedKey.toLowerCase() === "n" ||
        key.escape ||
        key.return
      ) {
        answerPermission("deny");
      }

      return;
    }

    if (sessionPicker !== null) {
      if (key.escape) {
        setSessionPicker(null);
        setStatus("Ready");
        return;
      }

      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;

        setSessionPicker(function (picker) {
          if (!picker) {
            return null;
          }

          const length = picker.sessions.length;
          const nextIndex =
            (picker.index + direction + length) % length;

          return {
            sessions: picker.sessions,
            index: nextIndex,
          };
        });
        return;
      }

      if (key.return) {
        const selected =
          sessionPicker.sessions[sessionPicker.index];

        if (selected) {
          void resumeSession(selected.id).catch(function (error) {
            addMessage(
              "error",
              "SESSION",
              getErrorMessage(error),
            );
          });
        }

        return;
      }

      return;
    }

    if (busy) {
      return;
    }

    if (slashSuggestions.length > 0) {
      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;

        setSlashIndex(function (oldIndex) {
          return (
            oldIndex +
            direction +
            slashSuggestions.length
          ) % slashSuggestions.length;
        });
        return;
      }

      if (key.tab || pressedKey === "\t") {
        const selected =
          slashSuggestions[selectedSlashIndex];

        if (selected) {
          completeSlashCommand(selected);
        }

        return;
      }

      if (key.escape) {
        setInput("");
        setCursor(0);
        setSlashIndex(0);
        return;
      }
    }

    if (key.return) {
      const selected =
        slashSuggestions[selectedSlashIndex];

      if (
        selected &&
        input.trim() !== selected.name
      ) {
        completeSlashCommand(selected);
        return;
      }

      void submitInput();
      return;
    }

    if (key.ctrl && pressedKey === "u") {
      setInput("");
      setCursor(0);
      setSlashIndex(0);
      return;
    }

    if (key.ctrl && pressedKey === "l") {
      replaceVisibleTranscript([]);
      return;
    }

    if (key.upArrow) {
      recallHistory(-1);
      return;
    }

    if (key.downArrow) {
      recallHistory(1);
      return;
    }

    if (key.leftArrow) {
      setCursor((oldCursor) => Math.max(0, oldCursor - 1));
      return;
    }

    if (key.rightArrow) {
      setCursor((oldCursor) =>
        Math.min(input.length, oldCursor + 1),
      );
      return;
    }

    if (key.home) {
      setCursor(0);
      return;
    }

    if (key.end) {
      setCursor(input.length);
      return;
    }

    if (key.backspace) {
      if (cursor > 0) {
        setInput(
          input.slice(0, cursor - 1) + input.slice(cursor),
        );
        setCursor(cursor - 1);
        setSlashIndex(0);
      }

      return;
    }

    if (key.delete) {
      if (cursor < input.length) {
        setInput(
          input.slice(0, cursor) + input.slice(cursor + 1),
        );
        setSlashIndex(0);
      }

      return;
    }

    if (pressedKey && !key.ctrl && !key.meta) {
      const text = pressedKey
        .replaceAll("\n", " ")
        .replaceAll("\r", " ");

      setInput(
        input.slice(0, cursor) +
          text +
          input.slice(cursor),
      );
      setCursor(cursor + text.length);
      setSlashIndex(0);
    }
  });

  function completeSlashCommand(
    command: SlashCommand,
  ): void {
    const completed =
      command.name + (command.argument ? " " : "");

    setInput(completed);
    setCursor(completed.length);
    setSlashIndex(0);
  }

  function recallHistory(direction: -1 | 1): void {
    const history = inputHistory.current;

    if (history.length === 0) {
      return;
    }

    const nextIndex = Math.max(
      0,
      Math.min(
        history.length,
        historyIndex.current + direction,
      ),
    );

    historyIndex.current = nextIndex;

    const nextInput =
      nextIndex === history.length
        ? ""
        : history[nextIndex] || "";

    setInput(nextInput);
    setCursor(nextInput.length);
    setSlashIndex(0);
  }

  return (
    <>
      <Static
        key={transcript.version}
        items={transcript.messages}
        style={{
          paddingLeft: 1,
          paddingRight: 1,
        }}
      >
        {function (message) {
          return (
            <Message
              key={message.id}
              message={message}
            />
          );
        }}
      </Static>

      <Box
        flexDirection="column"
        width="100%"
        maxHeight={Math.max(1, windowSize.rows - 1)}
        overflowY="hidden"
      >
        <Header
          model={model}
          sessionId={sessionId}
          sessionTitle={sessionTitle}
          busy={busy}
          status={status}
          stats={stats}
        />

        <Box
          flexDirection="column"
          maxHeight={Math.max(1, windowSize.rows - 14)}
          justifyContent="flex-end"
          overflowY="hidden"
        >
          <Box
            flexDirection="column"
            paddingX={1}
          >
            {liveStreamingText ? (
              <Message
                message={{
                  id: -1,
                  kind: "assistant",
                  title: "NANO · STREAMING",
                  text: liveStreamingText,
                  display: "plain",
                  language: null,
                }}
              />
            ) : null}

            {activeTools.map(function (tool) {
              return (
                <Box
                  key={tool.id}
                  marginTop={1}
                >
                  <Text color="yellow">
                    │ ◐ {tool.name}
                  </Text>
                  {tool.detail ? (
                    <Text dimColor> · {tool.detail}</Text>
                  ) : null}
                </Box>
              );
            })}
          </Box>

          {pendingApproval ? (
            <ApprovalCard approval={pendingApproval} />
          ) : null}

          {!pendingApproval &&
          !sessionPicker &&
          !busy &&
          slashSuggestions.length > 0 ? (
            <SlashMenu
              commands={slashSuggestions}
              selectedIndex={selectedSlashIndex}
            />
          ) : null}
        </Box>

        <InputBox
          input={input}
          cursor={cursor}
          busy={busy}
          status={status}
          sessionPicker={sessionPicker}
        />

        <Box paddingX={1}>
          <Text dimColor>
            {pendingApproval
              ? "y once · a session · n deny · Ctrl+C cancel"
              : sessionPicker
                ? "↑/↓ select · Enter resume · Esc cancel"
                : slashSuggestions.length > 0
                  ? "↑/↓ select · Tab complete · Enter run · Esc close"
                : (
                    `Enter send · ↑/↓ history · wheel scroll · ` +
                    `Ctrl+C ${busy ? "cancel" : "exit"} · /help`
                  )}
          </Text>
        </Box>
      </Box>
    </>
  );
}

function Header(props: {
  model: string;
  sessionId: string;
  sessionTitle: string;
  busy: boolean;
  status: string;
  stats: AgentStats;
}) {
  const contextPercent = Math.min(
    100,
    Math.round(
      (props.stats.contextTokens /
        props.stats.maxContextTokens) *
        100,
    ),
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={1}
      marginBottom={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          ◆ MiniCoder
        </Text>
        <Spinner
          active={props.busy}
          label={props.status}
        />
      </Box>

      <Box>
        <Text>
          <Text bold color="white">
            {truncateText(props.sessionTitle, 62)}
          </Text>
          <Text dimColor> · </Text>
          <Text color="cyan">
            {shortSessionId(props.sessionId)}
          </Text>
        </Text>
      </Box>

      <Box>
        <Text>
          <Text dimColor>model </Text>
          <Text color="cyan">{props.model}</Text>
          <Text dimColor> · </Text>
          <Text color="green">autosave on</Text>
        </Text>
      </Box>

      <Box>
        <Text>
          <Text dimColor>context </Text>
          <Text color={contextPercent > 80 ? "yellow" : "white"}>
            {formatCompact(props.stats.contextTokens)}
            /
            {formatCompact(props.stats.maxContextTokens)}
          </Text>
          <Text dimColor> · api </Text>
          <Text>
            {formatCompact(props.stats.usage.totalTokens)}
          </Text>
          <Text dimColor> · files </Text>
          <Text>{props.stats.changedFileCount}</Text>
        </Text>
      </Box>
    </Box>
  );
}

function Message(props: { message: UiMessage }) {
  const message = props.message;
  const colors: Record<UiMessage["kind"], string> = {
    user: "green",
    assistant: "cyan",
    tool: "yellow",
    info: "blue",
    error: "red",
  };
  const color = colors[message.kind] as
    | "green"
    | "cyan"
    | "yellow"
    | "blue"
    | "red";

  return (
    <Box
      flexDirection="column"
      marginTop={1}
      paddingLeft={1}
      borderStyle="single"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={color}
    >
      <Text bold color={color}>
        {message.title}
      </Text>
      <Output
        text={message.text}
        display={message.display}
        language={message.language}
      />
    </Box>
  );
}

function SlashMenu(props: {
  commands: SlashCommand[];
  selectedIndex: number;
}) {
  const maximum = 6;
  const lastStart = Math.max(
    0,
    props.commands.length - maximum,
  );
  const start = Math.max(
    0,
    Math.min(props.selectedIndex - 2, lastStart),
  );
  const visible = props.commands.slice(
    start,
    start + maximum,
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={1}
      marginTop={1}
    >
      <Text bold color="cyan">
        COMMANDS
      </Text>
      {visible.map(function (command, index) {
        const commandIndex = start + index;
        const selected =
          commandIndex === props.selectedIndex;
        const usage =
          command.name +
          (command.argument
            ? ` ${command.argument}`
            : "");

        return (
          <Text
            key={command.name}
            bold={selected}
            color={selected ? "cyan" : "white"}
            dimColor={!selected}
          >
            {selected ? "› " : "  "}
            {usage.padEnd(24)}
            {command.description}
          </Text>
        );
      })}
      <Text dimColor>
        {props.selectedIndex + 1}/{props.commands.length}
      </Text>
    </Box>
  );
}

function ApprovalCard(props: {
  approval: PendingApproval;
}) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      marginTop={1}
    >
      <Text bold color="yellow">
        PERMISSION REQUEST
      </Text>
      <Text dimColor>
        {props.approval.action} · {props.approval.name}
        {props.approval.detail
          ? ` · ${props.approval.detail}`
          : ""}
      </Text>
      <Output
        text={props.approval.target}
        display={
          props.approval.action === "command"
            ? "shell"
            : "plain"
        }
      />
      <Text>
        <Text bold color="green">[y]</Text>
        <Text> once </Text>
        <Text bold color="cyan">[a]</Text>
        <Text> session </Text>
        <Text bold color="red">[n]</Text>
        <Text> deny</Text>
      </Text>
    </Box>
  );
}

function InputBox(props: {
  input: string;
  cursor: number;
  busy: boolean;
  status: string;
  sessionPicker: SessionPicker | null;
}) {
  if (props.sessionPicker) {
    const selected =
      props.sessionPicker.sessions[props.sessionPicker.index];
    const visibleSessions = getVisibleSessions(
      props.sessionPicker,
    );

    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="blue"
        paddingX={1}
        marginTop={1}
      >
        <Text bold color="cyan">
          RESUME SESSION
        </Text>
        {visibleSessions.map(function (session) {
          const selectedSession =
            session.id === selected?.id;

          return (
            <Text
              key={session.id}
              bold={selectedSession}
              color={selectedSession ? "cyan" : "white"}
              dimColor={!selectedSession}
            >
              {selectedSession ? "› " : "  "}
              {truncateText(session.title, 48)}
              <Text dimColor>
                {" "}· {shortSessionId(session.id)}
              </Text>
            </Text>
          );
        })}
        {selected ? (
          <Text dimColor>
            {selected.model} · {selected.messageCount} messages ·{" "}
            {formatCompact(selected.totalTokens)} tokens ·{" "}
            {formatSessionDate(selected.savedAt)} ·{" "}
            {props.sessionPicker.index + 1}/
            {props.sessionPicker.sessions.length}
          </Text>
        ) : null}
      </Box>
    );
  }

  const before = props.input.slice(0, props.cursor);
  const atCursor = props.input[props.cursor] || " ";
  const after = props.input.slice(props.cursor + 1);

  return (
    <Box
      borderStyle="round"
      borderColor={props.busy ? "yellow" : "cyan"}
      paddingX={1}
      marginTop={1}
    >
      <Text bold color={props.busy ? "yellow" : "cyan"}>
        ›{" "}
      </Text>

      {props.busy ? (
        <Text dimColor>{props.status}...</Text>
      ) : (
        <Text>
          {before}
          <Text inverse>{atCursor}</Text>
          {after}
        </Text>
      )}
    </Box>
  );
}

function getSlashSuggestions(
  input: string,
): SlashCommand[] {
  if (!/^\/[^\s]*$/.test(input)) {
    return [];
  }

  const query = input.toLowerCase();

  return slashCommands.filter(function (command) {
    return command.name.startsWith(query);
  });
}

function getVisibleSessions(
  picker: SessionPicker,
): SessionSummary[] {
  const maximum = 5;
  const lastStart = Math.max(
    0,
    picker.sessions.length - maximum,
  );
  const start = Math.max(
    0,
    Math.min(picker.index - 2, lastStart),
  );

  return picker.sessions.slice(start, start + maximum);
}

function getMessageContentText(message: unknown): string {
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

function shortSessionId(id: string): string {
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    return id.slice(0, 8);
  }

  return truncateText(id, 16);
}

function truncateText(text: string, maximum: number): string {
  if (text.length <= maximum) {
    return text;
  }

  return `${text.slice(0, Math.max(1, maximum - 3))}...`;
}

function formatSessionDate(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getToolDetail(
  args: Record<string, unknown>,
): string {
  const preferredKeys = [
    "file_path",
    "query",
    "pattern",
    "command",
    "prompt",
  ];

  for (const key of preferredKeys) {
    const value = args[key];

    if (typeof value === "string" && value) {
      return value.length > 80
        ? `${value.slice(0, 77)}...`
        : value;
    }
  }

  return "";
}

function limitDisplayText(text: string): string {
  const lines = text.split("\n");

  if (text.length <= 12_000 && lines.length <= 120) {
    return text;
  }

  const first = lines.slice(0, 80).join("\n").slice(0, 9_000);
  const last = lines.slice(-20).join("\n").slice(-2_000);

  return `${first}\n... display shortened ...\n${last}`;
}

export function limitLiveDisplayText(
  text: string,
  terminalColumns: number,
  maximumRows: number,
): string {
  if (!text) {
    return "";
  }

  const marker = "... earlier live output hidden ...";
  const rowsForText = Math.max(1, maximumRows - 1);
  const contentColumns = Math.max(20, terminalColumns - 6);
  const charactersPerRow = Math.max(
    10,
    Math.floor(contentColumns / 2),
  );
  const lines = text.split("\n");
  const keptLines: string[] = [];
  let remainingRows = rowsForText;
  let index = lines.length - 1;
  let shortened = false;

  while (index >= 0 && remainingRows > 0) {
    const line = lines[index] || "";
    const characters = Array.from(line);
    const lineRows = Math.max(
      1,
      Math.ceil(characters.length / charactersPerRow),
    );

    if (lineRows <= remainingRows) {
      keptLines.unshift(line);
      remainingRows -= lineRows;
      index -= 1;
      continue;
    }

    const characterBudget =
      remainingRows * charactersPerRow;

    if (characterBudget > 0) {
      keptLines.unshift(
        characters.slice(-characterBudget).join(""),
      );
    }

    shortened = true;
    break;
  }

  if (index >= 0) {
    shortened = true;
  }

  if (!shortened) {
    return text;
  }

  return `${marker}\n${keptLines.join("\n")}`;
}

function formatCompact(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }

  return String(value);
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
