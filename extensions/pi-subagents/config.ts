import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseDocument } from "yaml";
import { isHarnessKind, type HarnessKind } from "./protocol.ts";

const rootKeys = new Set(["agents"]);
const entryKeys = new Set(["harness", "model", "description"]);

export interface ModelCatalogEntry {
  harness: HarnessKind;
  model: string;
  description?: string;
  source: "user" | "project";
  path: string;
}

export interface LoadModelCatalogOptions {
  cwd: string;
  projectTrusted: boolean;
  agentDir?: string;
}

function object(value: unknown, location: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${location} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  location: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0)
    throw new Error(`${location} has unknown field ${unknown[0]}`);
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  location: string,
): string {
  const field = value[key];
  if (typeof field !== "string" || field.length === 0)
    throw new Error(`${location}.${key} must be a non-empty string`);
  return field;
}

function optionalString(
  value: Record<string, unknown>,
  key: string,
  location: string,
): string | undefined {
  const field = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "string" || field.length === 0)
    throw new Error(`${location}.${key} must be a non-empty string`);
  return field;
}

async function readYaml(
  path: string,
): Promise<{ exists: false } | { exists: true; value: unknown }> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { exists: false };
    throw error;
  }
  const document = parseDocument(source, { strict: true, uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new Error(
      `${path}: ${document.errors.map((error) => error.message).join("; ")}`,
    );
  }
  return { exists: true, value: document.toJS() };
}

async function catalog(
  path: string,
  source: "user" | "project",
): Promise<ModelCatalogEntry[] | undefined> {
  const file = await readYaml(path);
  if (!file.exists) return undefined;
  const root = object(file.value, path);
  exactKeys(root, rootKeys, path);
  if (!Array.isArray(root.agents))
    throw new Error(`${path}.agents must be a list`);
  const seen = new Set<string>();
  return root.agents.map((candidate, index) => {
    const location = `${path}.agents[${index}]`;
    const entry = object(candidate, location);
    exactKeys(entry, entryKeys, location);
    const harness = requiredString(entry, "harness", location);
    if (!isHarnessKind(harness))
      throw new Error(`${location}.harness must be pi, claude, or agy`);
    const model = requiredString(entry, "model", location);
    const key = `${harness}\0${model}`;
    if (seen.has(key))
      throw new Error(`${location} duplicates ${harness}/${model}`);
    seen.add(key);
    const description = optionalString(entry, "description", location);
    return {
      harness,
      model,
      ...(description === undefined ? {} : { description }),
      source,
      path,
    };
  });
}

export async function loadModelCatalog(
  options: LoadModelCatalogOptions,
): Promise<ModelCatalogEntry[]> {
  const userPath = join(options.agentDir ?? getAgentDir(), "subagents.yaml");
  const projectPath = join(options.cwd, CONFIG_DIR_NAME, "subagents.yaml");
  if (options.projectTrusted) {
    const project = await catalog(projectPath, "project");
    if (project !== undefined) return project;
  }
  return (await catalog(userPath, "user")) ?? [];
}
