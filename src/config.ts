import { loadEnvFile } from "node:process";

export interface AppConfig {
  apiKey: string;
  model: string;
  baseUrl: string | undefined;
  maxContextTokens: number;
  rootDirectory: string;
}

export function loadConfig(rootDirectory: string): AppConfig {
  try {
    loadEnvFile(".env");
  } catch {
    // Environment variables may already be set outside a .env file.
  }

  const apiKey =
    process.env.OPENAI_API_KEY ||
    process.env.openai_api_key;

  const model =
    process.env.MODEL ||
    process.env.model;

  const baseUrl =
    process.env.OPENAI_BASE_URL ||
    process.env.openai_base_url;

  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is missing from .env.");
  }

  if (!model) {
    throw new Error("MODEL is missing from .env.");
  }

  return {
    apiKey: apiKey,
    model: model,
    baseUrl: baseUrl,
    maxContextTokens: readPositiveInteger(
      process.env.MAX_CONTEXT_TOKENS,
      128_000,
    ),
    rootDirectory: rootDirectory,
  };
}

function readPositiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) {
    return fallback;
  }

  const number = Number.parseInt(value, 10);

  if (!Number.isFinite(number) || number <= 0) {
    return fallback;
  }

  return number;
}
