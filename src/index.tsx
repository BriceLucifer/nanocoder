#!/usr/bin/env node

import { render } from "ink";
import { loadConfig } from "./config.ts";
import { SessionStore } from "./session.ts";
import type { SavedSession } from "./types.ts";
import { App } from "./ui/App.tsx";

interface CliArguments {
  help: boolean;
  resumeLatest: boolean;
  resumeId: string | null;
  openSessionPicker: boolean;
}

async function main(): Promise<void> {
  const argumentsValue = parseArguments(process.argv.slice(2));

  if (argumentsValue.help) {
    console.log(`
MiniCoder

Usage:
  minicoder
  minicoder --continue
  minicoder --resume [session-id]

Options:
  -c, --continue        Resume the most recent session
  -r, --resume [id]    Open the picker or resume by ID/prefix
  -h, --help           Show this help
`.trim());
    return;
  }

  const config = loadConfig(process.cwd());
  let initialSession: SavedSession | null = null;

  if (
    argumentsValue.resumeLatest ||
    argumentsValue.resumeId
  ) {
    const sessions = new SessionStore(config.rootDirectory);

    if (argumentsValue.resumeLatest) {
      initialSession = await sessions.loadLatest();

      if (!initialSession) {
        throw new Error("No saved sessions yet.");
      }
    } else {
      initialSession = await sessions.load(
        argumentsValue.resumeId!,
      );
    }
  }

  render(
    <App
      config={config}
      initialSession={initialSession}
      openSessionPicker={argumentsValue.openSessionPicker}
    />,
    {
      exitOnCtrlC: false,
    },
  );
}

void main().catch(function (error) {
  console.error(`Error: ${getErrorMessage(error)}`);
  process.exitCode = 1;
});

function parseArguments(args: string[]): CliArguments {
  let help = false;
  let resumeLatest = false;
  let resumeId: string | null = null;
  let openSessionPicker = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }

    if (argument === "--continue" || argument === "-c") {
      assertNoResumeMode(
        resumeLatest,
        resumeId,
        openSessionPicker,
      );
      resumeLatest = true;
      continue;
    }

    if (argument === "--resume" || argument === "-r") {
      assertNoResumeMode(
        resumeLatest,
        resumeId,
        openSessionPicker,
      );
      const value = args[index + 1];

      if (!value || value.startsWith("-")) {
        openSessionPicker = true;
        continue;
      }

      resumeId = value;
      index += 1;
      continue;
    }

    throw new Error(`Unknown option: ${argument}`);
  }

  return {
    help: help,
    resumeLatest: resumeLatest,
    resumeId: resumeId,
    openSessionPicker: openSessionPicker,
  };
}

function assertNoResumeMode(
  resumeLatest: boolean,
  resumeId: string | null,
  openSessionPicker: boolean,
): void {
  if (resumeLatest || resumeId || openSessionPicker) {
    throw new Error(
      "Choose only one of --continue or --resume.",
    );
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
