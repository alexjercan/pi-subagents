import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadModelCatalog } from "../extensions/pi-subagents/config.ts";

async function configuration(
  user: string | undefined,
  project: string | undefined,
) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagents-config-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  if (user !== undefined)
    await writeFile(join(agentDir, "subagents.yaml"), user);
  if (project !== undefined)
    await writeFile(join(cwd, ".pi", "subagents.yaml"), project);
  return {
    agentDir,
    cwd,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("Trusted project catalog replaces user catalog completely", async () => {
  const files = await configuration(
    `agents:
  - harness: pi
    model: openai/gpt-user
    description: User model.
  - harness: claude
    model: haiku
`,
    `agents:
  - harness: claude
    model: opus
    description: Project opus.
  - harness: agy
    model: gemini-4-neon
`,
  );
  try {
    const loaded = await loadModelCatalog({
      cwd: files.cwd,
      agentDir: files.agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(loaded, [
      {
        harness: "claude",
        model: "opus",
        description: "Project opus.",
        source: "project",
        path: join(files.cwd, ".pi", "subagents.yaml"),
      },
      {
        harness: "agy",
        model: "gemini-4-neon",
        source: "project",
        path: join(files.cwd, ".pi", "subagents.yaml"),
      },
    ]);
  } finally {
    await files.close();
  }
});

test("Trusted empty project catalog replaces user catalog", async () => {
  const files = await configuration(
    `agents:
  - harness: claude
    model: opus
`,
    `agents: []
`,
  );
  try {
    assert.deepEqual(
      await loadModelCatalog({
        cwd: files.cwd,
        agentDir: files.agentDir,
        projectTrusted: true,
      }),
      [],
    );
  } finally {
    await files.close();
  }
});

test("Trusted project without a catalog falls back to user catalog", async () => {
  const files = await configuration(
    `agents:
  - harness: claude
    model: opus
    description: Best for coding.
  - harness: pi
    model: opus
`,
    undefined,
  );
  try {
    const loaded = await loadModelCatalog({
      cwd: files.cwd,
      agentDir: files.agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(loaded, [
      {
        harness: "claude",
        model: "opus",
        description: "Best for coding.",
        source: "user",
        path: join(files.agentDir, "subagents.yaml"),
      },
      {
        harness: "pi",
        model: "opus",
        source: "user",
        path: join(files.agentDir, "subagents.yaml"),
      },
    ]);
  } finally {
    await files.close();
  }
});

test("Untrusted project configuration is not read", async () => {
  const files = await configuration(
    `agents:
  - harness: pi
    model: openai/gpt-test
    description: User model.
`,
    "invalid: [",
  );
  try {
    const loaded = await loadModelCatalog({
      cwd: files.cwd,
      agentDir: files.agentDir,
      projectTrusted: false,
    });
    assert.deepEqual(loaded, [
      {
        harness: "pi",
        model: "openai/gpt-test",
        description: "User model.",
        source: "user",
        path: join(files.agentDir, "subagents.yaml"),
      },
    ]);
  } finally {
    await files.close();
  }
});

test("Bundled example and project catalogs load valid model entries", async () => {
  const exampleSource = await readFile(
    join(process.cwd(), "examples", "subagents.yaml"),
    "utf8",
  );
  const projectSource = await readFile(
    join(process.cwd(), ".pi", "subagents.yaml"),
    "utf8",
  );
  const files = await configuration(exampleSource, projectSource);
  try {
    const example = await loadModelCatalog({
      cwd: files.cwd,
      agentDir: files.agentDir,
      projectTrusted: false,
    });
    assert.deepEqual(
      example.map((entry) => [entry.harness, entry.model]),
      [
        ["claude", "haiku"],
        ["pi", "openai-codex/gpt-6-luna"],
        ["claude", "sonnet"],
        ["claude", "opus"],
      ],
    );
    const project = await loadModelCatalog({
      cwd: files.cwd,
      agentDir: files.agentDir,
      projectTrusted: true,
    });
    assert.deepEqual(
      project.map((entry) => [entry.harness, entry.model]),
      [
        ["claude", "haiku"],
        ["claude", "sonnet"],
        ["claude", "opus"],
        ["claude", "fable"],
        ["pi", "openai-codex/gpt-6-luna"],
        ["pi", "qwen/Qwen3.5-9B"],
        ["pi", "openai-codex/gpt-6.2-sol"],
        ["agy", "gemini-4-neon"],
      ],
    );
  } finally {
    await files.close();
  }
});

test("Missing configuration files produce no models", async () => {
  const files = await configuration(undefined, undefined);
  try {
    assert.deepEqual(
      await loadModelCatalog({
        cwd: files.cwd,
        agentDir: files.agentDir,
        projectTrusted: true,
      }),
      [],
    );
  } finally {
    await files.close();
  }
});

test("Invalid catalog configuration fails loudly", async () => {
  const invalidSources = [
    {
      source: "",
      error: /must be a mapping/,
    },
    {
      source: `agents:
  scout:
    harness: claude
    model: haiku
`,
      error: /agents must be a list/,
    },
    {
      source: `models: []
`,
      error: /unknown field models/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    thinking: high
`,
      error: /unknown field thinking/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    permissionMode: auto
`,
      error: /unknown field permissionMode/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    tools: [read]
`,
      error: /unknown field tools/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    delegates: [scout]
`,
      error: /unknown field delegates/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    system: Work.
`,
      error: /unknown field system/,
    },
    {
      source: `agents:
  - harness: unknown
    model: opus
`,
      error: /harness must be pi, claude, or agy/,
    },
    {
      source: `agents:
  - harness: claude
    model: ""
`,
      error: /model must be a non-empty string/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
    description: ""
`,
      error: /description must be a non-empty string/,
    },
    {
      source: `agents:
  - harness: claude
    model: opus
  - harness: claude
    model: opus
`,
      error: /duplicates claude\/opus/,
    },
  ];

  for (const invalid of invalidSources) {
    const files = await configuration(invalid.source, undefined);
    try {
      await assert.rejects(
        loadModelCatalog({
          cwd: files.cwd,
          agentDir: files.agentDir,
          projectTrusted: true,
        }),
        invalid.error,
      );
    } finally {
      await files.close();
    }
  }
});
