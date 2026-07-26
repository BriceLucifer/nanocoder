import { Box, Text } from "ink";
import {
  highlight,
  supportsLanguage,
} from "cli-highlight";
import type {
  ToolDisplay,
} from "@tool";

interface OutputProps {
  text: string;
  display?: ToolDisplay | "markdown";
  language?: string | null;
}

interface MarkdownPart {
  type: "text" | "code";
  text: string;
  language: string | null;
}

export function Output(props: OutputProps) {
  const display = props.display || "plain";

  if (display === "markdown") {
    return <MarkdownOutput text={props.text} />;
  }

  if (display === "diff") {
    return <DiffOutput text={props.text} />;
  }

  if (display === "shell") {
    return <ShellOutput text={props.text} />;
  }

  if (display === "code") {
    return (
      <CodeOutput
        text={props.text}
        language={props.language || null}
      />
    );
  }

  return <Text wrap="wrap">{props.text}</Text>;
}

function MarkdownOutput(props: { text: string }) {
  const parts = parseMarkdown(props.text);

  return (
    <Box flexDirection="column">
      {parts.map(function (part, index) {
        if (part.type === "code") {
          return (
            <Box
              key={index}
              flexDirection="column"
              borderStyle="round"
              borderColor="gray"
              paddingX={1}
              marginY={1}
            >
              {part.language ? (
                <Text dimColor>{part.language}</Text>
              ) : null}
              <CodeOutput
                text={part.text}
                language={part.language}
              />
            </Box>
          );
        }

        return (
          <Text
            key={index}
            wrap="wrap"
          >
            {part.text}
          </Text>
        );
      })}
    </Box>
  );
}

function CodeOutput(props: {
  text: string;
  language: string | null;
}) {
  let rendered = props.text;

  try {
    const language =
      props.language &&
      supportsLanguage(props.language)
        ? props.language
        : undefined;

    rendered = language
      ? highlight(props.text, {
          language: language,
          ignoreIllegals: true,
        })
      : highlight(props.text, {
          ignoreIllegals: true,
          languageSubset: [
            "typescript",
            "javascript",
            "python",
            "json",
            "bash",
          ],
        });
  } catch {
    rendered = props.text;
  }

  return <Text wrap="wrap">{rendered}</Text>;
}

function DiffOutput(props: { text: string }) {
  return (
    <Box flexDirection="column">
      {props.text.split("\n").map(function (line, index) {
        let color:
          | "green"
          | "red"
          | "cyan"
          | "gray"
          | undefined;

        if (line.startsWith("+") && !line.startsWith("+++")) {
          color = "green";
        } else if (
          line.startsWith("-") &&
          !line.startsWith("---")
        ) {
          color = "red";
        } else if (line.startsWith("@@")) {
          color = "cyan";
        } else if (
          line.startsWith("---") ||
          line.startsWith("+++") ||
          line.startsWith("Index:")
        ) {
          color = "gray";
        }

        return (
          <Text
            key={index}
            color={color || "white"}
            dimColor={color === "gray"}
          >
            {line || " "}
          </Text>
        );
      })}
    </Box>
  );
}

function ShellOutput(props: { text: string }) {
  return (
    <Box flexDirection="column">
      {props.text.split("\n").map(function (line, index) {
        const lower = line.toLowerCase();
        const isError =
          lower.includes("[error]") ||
          lower.includes("error:") ||
          lower.includes("failed") ||
          lower.includes("command cancelled");
        const isWarning =
          lower.includes("warning") ||
          lower.includes("[stderr]");

        return (
          <Text
            key={index}
            color={
              isError
                ? "red"
                : isWarning
                  ? "yellow"
                  : "white"
            }
          >
            {line || " "}
          </Text>
        );
      })}
    </Box>
  );
}

function parseMarkdown(text: string): MarkdownPart[] {
  const parts: MarkdownPart[] = [];
  const pattern = /```([^\n`]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index;

    if (index > lastIndex) {
      parts.push({
        type: "text",
        text: text.slice(lastIndex, index),
        language: null,
      });
    }

    parts.push({
      type: "code",
      text: (match[2] || "").replace(/\n$/, ""),
      language: normalizeLanguage(match[1] || ""),
    });

    lastIndex = index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push({
      type: "text",
      text: text.slice(lastIndex),
      language: null,
    });
  }

  if (parts.length === 0) {
    parts.push({
      type: "text",
      text: text,
      language: null,
    });
  }

  return parts;
}

function normalizeLanguage(value: string): string | null {
  const language = value.trim().toLowerCase();
  const aliases: Record<string, string> = {
    js: "javascript",
    jsx: "javascript",
    py: "python",
    sh: "bash",
    ts: "typescript",
    tsx: "typescript",
  };

  return aliases[language] || language || null;
}
