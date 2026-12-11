import type { HarnessEvent, HarnessMessage } from "./harness.ts";

export const HARNESSES = ["pi", "claude", "agy"] as const;
export type HarnessKind = (typeof HARNESSES)[number];
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type PiThinkingLevel = ThinkingLevel;
export type ClaudeThinkingLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type AgyThinkingLevel = "low" | "medium" | "high" | "xhigh";

export type HarnessConfig =
  | { harness: "pi"; model: string; thinking: PiThinkingLevel }
  | { harness: "agy"; model: string; thinking: AgyThinkingLevel }
  | { harness: "claude"; model: string; thinking: ClaudeThinkingLevel };

const harnessKinds = new Set<string>(HARNESSES);
const piThinkingLevels = new Set<string>(THINKING_LEVELS);
const claudeThinkingLevels = new Set<string>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const agyThinkingLevels = new Set<string>(["low", "medium", "high", "xhigh"]);

export function isHarnessKind(value: string): value is HarnessKind {
  return harnessKinds.has(value);
}

export function buildHarnessConfig(
  harness: string,
  model: string,
  thinking: string,
): HarnessConfig {
  if (!isHarnessKind(harness))
    throw new Error("Harness must be pi, claude, or agy");
  if (!model) throw new Error("Model must be a non-empty string");
  if (harness === "agy") {
    if (!agyThinkingLevels.has(thinking))
      throw new Error(`Thinking ${thinking} is not supported by agy`);
    return { harness, model, thinking: thinking as AgyThinkingLevel };
  }
  if (harness === "pi") {
    if (!piThinkingLevels.has(thinking))
      throw new Error(`Thinking ${thinking} is not supported by pi`);
    return { harness, model, thinking: thinking as PiThinkingLevel };
  }
  if (!claudeThinkingLevels.has(thinking))
    throw new Error(`Thinking ${thinking} is not supported by claude`);
  return { harness, model, thinking: thinking as ClaudeThinkingLevel };
}

export interface NormalizedRecord {
  events: HarnessEvent[];
  finalText?: string;
  error?: string;
  settled?: boolean;
  reply?: unknown | Promise<unknown>;
}

export interface HarnessAdapter {
  process: {
    command: string;
    args: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
  };
  opening: unknown[];
  prompt(message: string): unknown;
  normalize(value: unknown): NormalizedRecord;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function message(value: unknown): HarnessMessage | undefined {
  const object = record(value);
  const role = string(object?.role);
  if (!object || !role || !("content" in object)) return undefined;
  return { role, content: object.content, value: object };
}

export function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map(record)
    .filter((block): block is Record<string, unknown> => block !== undefined)
    .filter((block) => block.type === "text")
    .map((block) => string(block.text) ?? "")
    .join("");
}
