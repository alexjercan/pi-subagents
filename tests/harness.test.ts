import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test, { after, before } from "node:test";
import {
  buildHarnessConfig,
  spawnHarness,
  type HarnessConfig,
  type HarnessDelegation,
  type HarnessEvent,
  type HarnessRequest,
} from "../extensions/pi-subagents/harness.ts";
import {
  createClaudeState,
  normalizeClaudeRecord,
} from "../extensions/pi-subagents/harnesses/claude.ts";
import { spawnJsonlProcess } from "../extensions/pi-subagents/process.ts";
import { createDelegationHost } from "../extensions/pi-subagents/mcp.ts";
import {
  createToolServer,
  type DelegationOperations,
} from "../extensions/pi-subagents/tools.ts";
import {
  agyFixture,
  claudeFixture,
  installExecutables,
  stderrLines,
} from "./fixtures.ts";

const runId = "5f0c2d1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
let fixtureDirectory = "";
let previousPath = "";

const claudeConfig: HarnessConfig = {
  harness: "claude",
  model: "sonnet",
  thinking: "high",
};
const piConfig: HarnessConfig = {
  harness: "pi",
  model: "openai/gpt-test",
  thinking: "medium",
};

const agyConfig: HarnessConfig = {
  harness: "agy",
  model: "gemini-4-neon",
  thinking: "high",
};

function request(prompt: string, resume = false): HarnessRequest {
  return {
    cwd: process.cwd(),
    prompt,
    runId,
    resume,
    sessionsDir: fixtureDirectory,
  };
}

function operations(
  overrides: Partial<DelegationOperations> = {},
): DelegationOperations {
  return {
    create: async () => ({ status: "running" }),
    message: async () => ({ status: "running" }),
    wait: async () => [],
    stop: async () => ({ status: "stopped" }),
    list: async () => ({ models: [], runs: [] }),
    ask: async () => "answer",
    ...overrides,
  };
}

function delegation(
  overrides: Partial<DelegationOperations> = {},
): HarnessDelegation {
  return {
    http: () => ({
      url: "http://127.0.0.1:1234/mcp",
      authorization: "Bearer secret",
    }),
    server: () =>
      createToolServer(operations(overrides), {
        callerRunId: runId,
      }),
  };
}

const fixture = `#!/usr/bin/env node
const harness = process.argv[1].split("/").at(-1);
const args = process.argv.slice(2);
process.stderr.write(JSON.stringify({ args, disableBackgroundTasks: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, waitCeiling: process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, noPrefix: process.env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX, childRunId: process.env.PI_SUBAGENTS_RUN_ID }) + "\\n");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  while (input.includes("\\n")) {
    const newline = input.indexOf("\\n");
    const command = JSON.parse(input.slice(0, newline));
    const prompt = command.message?.content ?? command.message;
    input = input.slice(newline + 1);
    if (command.type === "control_request") {
      process.stderr.write(JSON.stringify({ control: command.request.subtype }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: command.request_id, response: {} } }) + "\\n");
      continue;
    }
    if (harness === "pi" && command.type !== "extension_ui_response" && (command.type !== "prompt" || command.streamingBehavior !== "steer")) continue;
    if (prompt === "malformed") {
      process.stdout.write("not-json\\n");
      continue;
    }
    if (prompt === "exit-unsettled") {
      process.stderr.write("fatal: boom\\n", () => process.exit(7));
      continue;
    }
    if (prompt === "wait") continue;
    if (prompt === "reject") {
      process.stdout.write(JSON.stringify({ type: "response", command: "prompt", success: false, error: "Authentication failed" }) + "\\n");
      continue;
    }
    if (prompt === "pi-error" || prompt === "pi-retry") {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } }) + "\\n");
      if (prompt === "pi-retry") process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      continue;
    }
    if (prompt === "dialog") {
      process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "notice", method: "notify", message: "hello" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Allow?" }) + "\\n");
      continue;
    }
    if (command.type === "extension_ui_response") {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(command) }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      continue;
    }
    if (prompt === "group") {
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => undefined);
      const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000)"], { stdio: "ignore" });
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "user", content: String(grandchild.pid) } }) + "\\n");
      continue;
    }
    const text = (fallback) => (prompt === "first" || prompt === "second" ? prompt + " report" : fallback);
    const events = harness === "pi" ? [
    { type: "tool_execution_start", toolCallId: "pi-call", toolName: "read", args: { path: "README.md" } },
    { type: "tool_execution_end", toolCallId: "pi-call", toolName: "read", result: { content: [{ type: "text", text: "read output" }] }, isError: false },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: text("pi finished") }], usage: { input: 10, output: 2, cacheRead: 4, cacheWrite: 1, totalTokens: 17, cost: { total: 0.25 } } } },
    { type: "agent_settled" }
  ] : [
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "claude working" }, { type: "tool_use", id: "claude-call", name: "Read", input: { file_path: "README.md" } }], usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 } } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "claude-call", content: "read output", is_error: false }] } },
    { type: "result", subtype: "success", is_error: false, result: text("claude finished"), usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 }, total_cost_usd: 0.5 }
  ];
    for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
  }
});
`;

before(async () => {
  fixtureDirectory = await mkdtemp(join(tmpdir(), "pi-subagents-harness-"));
  previousPath = process.env.PATH ?? "";
  for (const name of ["pi", "claude"]) {
    const path = join(fixtureDirectory, name);
    await writeFile(path, fixture);
    await chmod(path, 0o755);
  }
  process.env.PATH = `${fixtureDirectory}:${previousPath}`;
});

after(async () => {
  process.env.PATH = previousPath;
  await rm(fixtureDirectory, { recursive: true, force: true });
});

test("buildHarnessConfig validates harness and per-harness thinking support", () => {
  assert.deepEqual(buildHarnessConfig("pi", "openai/gpt-test", "off"), {
    harness: "pi",
    model: "openai/gpt-test",
    thinking: "off",
  });
  assert.deepEqual(buildHarnessConfig("claude", "opus", "max"), {
    harness: "claude",
    model: "opus",
    thinking: "max",
  });
  assert.deepEqual(buildHarnessConfig("agy", "gemini-4-neon", "xhigh"), {
    harness: "agy",
    model: "gemini-4-neon",
    thinking: "xhigh",
  });
  assert.throws(
    () => buildHarnessConfig("unknown", "opus", "high"),
    /Harness must be pi, claude, or agy/,
  );
  assert.throws(
    () => buildHarnessConfig("claude", "", "high"),
    /Model must be a non-empty string/,
  );
  assert.throws(
    () => buildHarnessConfig("claude", "sonnet", "minimal"),
    /Thinking minimal is not supported by claude/,
  );
  assert.throws(
    () => buildHarnessConfig("agy", "gemini-4-neon", "max"),
    /Thinking max is not supported by agy/,
  );
  assert.throws(
    () => buildHarnessConfig("pi", "openai/gpt-test", "extreme"),
    /Thinking extreme is not supported by pi/,
  );
});

test("Pi emits messages, tool lifecycle, usage, and configured arguments", async () => {
  const events: HarnessEvent[] = [];
  const run = spawnHarness(
    request("inspect"),
    piConfig,
    { system: "Inspect carefully." },
    (event) => events.push(event),
  );
  const result = await run.completion;
  const invocation = stderrLines(result.stderr)[0] as { args: string[] };

  assert.equal(result.exitCode, 0);
  assert.equal(result.report, "pi finished");
  assert.deepEqual(invocation.args, [
    "--mode",
    "rpc",
    "--session-id",
    runId,
    "--session-dir",
    fixtureDirectory,
    "--model",
    "openai/gpt-test",
    "--thinking",
    "medium",
    "--append-system-prompt",
    "Inspect carefully.",
  ]);
  assert.equal(invocation.args.includes("--tools"), false);
  assert.deepEqual(
    events.map((event) => event.type),
    ["tool_start", "tool_end", "message", "usage"],
  );
  assert.deepEqual(events[0], {
    type: "tool_start",
    id: "pi-call",
    name: "read",
    input: { path: "README.md" },
  });
  assert.deepEqual(events[3], {
    type: "usage",
    usage: {
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 4,
      cacheWriteTokens: 1,
      contextTokens: 17,
      costUsd: 0.25,
      cumulative: false,
    },
  });
});

test("A delegating Pi child loads the bridge and keeps default tools", async () => {
  const run = spawnHarness(
    request("inspect"),
    piConfig,
    {
      system: "Delegate.",
      delegation: delegation(),
    },
    () => undefined,
  );
  const result = await run.completion;
  const invocation = stderrLines(result.stderr)[0] as { args: string[] };
  const extensionIndex = invocation.args.indexOf("--extension");
  assert.ok(extensionIndex > 0);
  assert.match(invocation.args[extensionIndex + 1] ?? "", /bridge\.ts$/);
  assert.equal(invocation.args.includes("--tools"), false);
});

test("A resumed Claude harness passes --resume with the run id", async () => {
  const run = spawnHarness(
    request("continue", true),
    claudeConfig,
    { system: "Implement carefully." },
    () => undefined,
  );
  const result = await run.completion;
  const invocation = stderrLines(result.stderr)[0] as { args: string[] };
  assert.equal(result.report, "claude finished");
  assert.deepEqual(invocation.args.slice(0, 3), ["--print", "--resume", runId]);
  assert.equal(invocation.args.includes("--session-id"), false);
});

test("Claude emits messages, tool lifecycle, usage, and configured invocation", async () => {
  const events: HarnessEvent[] = [];
  const run = spawnHarness(
    request("inspect"),
    claudeConfig,
    {
      system: "Implement carefully.",
      delegation: delegation(),
    },
    (event) => events.push(event),
  );
  const result = await run.completion;
  const lines = stderrLines(result.stderr);
  const invocation = lines[0] as {
    args: string[];
    disableBackgroundTasks?: string;
    waitCeiling: string;
    noPrefix: string;
  };

  assert.equal(result.exitCode, 0);
  assert.equal(result.report, "claude finished");
  assert.equal(invocation.disableBackgroundTasks, undefined);
  assert.equal(invocation.waitCeiling, "0");
  assert.equal(invocation.noPrefix, "1");
  assert.deepEqual(invocation.args.slice(0, 9), [
    "--print",
    "--session-id",
    runId,
    "--model",
    "sonnet",
    "--effort",
    "high",
    "--permission-mode",
    "bypassPermissions",
  ]);
  const systemIndex = invocation.args.indexOf("--append-system-prompt");
  assert.deepEqual(invocation.args.slice(systemIndex, systemIndex + 2), [
    "--append-system-prompt",
    "Implement carefully.",
  ]);
  assert.equal(invocation.args.includes("--tools"), false);
  assert.ok(invocation.args.includes("--input-format"));
  assert.ok(invocation.args.includes("stream-json"));
  assert.equal(invocation.args.includes("--mcp-config"), false);
  assert.ok(invocation.args.includes("--strict-mcp-config"));
  const allowedIndex = invocation.args.indexOf("--allowedTools");
  assert.deepEqual(invocation.args.slice(allowedIndex, allowedIndex + 4), [
    "--allowedTools",
    "subagent_create,subagent_message,subagent_wait,subagent_list,subagent_stop,subagent_ask",
    "--disallowedTools",
    "Task,Agent,AskUserQuestion",
  ]);
  assert.deepEqual(lines[1], { control: "initialize" });
  assert.deepEqual(
    events.map((event) => event.type),
    ["message", "tool_start", "usage", "message", "tool_end", "usage"],
  );
  assert.deepEqual(events[2], {
    type: "usage",
    usage: {
      inputTokens: 12,
      outputTokens: 2,
      cacheReadTokens: 5,
      cacheWriteTokens: 1,
      contextTokens: 20,
      cumulative: false,
    },
  });
  assert.deepEqual(events[4], {
    type: "tool_end",
    id: "claude-call",
    name: "Read",
    output: "read output",
    isError: false,
  });
  assert.deepEqual(events[5], {
    type: "usage",
    usage: {
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 5,
      cacheWriteTokens: 1,
      costUsd: 0.5,
      cumulative: true,
    },
  });
});

test("Claude answers SDK MCP control requests over its own stdio", async () => {
  let answer: (value: string) => void = () => undefined;
  let asked = "";
  const executables = await installExecutables({
    claude: claudeFixture(`
onPrompt(async (content) => {
  const answered = await mcp.call("subagent_ask", { prompt: "Which color?" });
  result(content + " -> " + answered.text);
});
`),
  });
  try {
    const run = spawnHarness(
      request("paint"),
      claudeConfig,
      {
        system: "Ask first.",
        delegation: delegation({
          ask: (_caller, prompt) => {
            asked = prompt;
            return new Promise<string>((resolve) => {
              answer = resolve;
            });
          },
        }),
      },
      () => undefined,
    );
    while (!asked) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 100));
    answer("teal");
    const result = await run.completion;
    const lines = stderrLines(result.stderr);
    assert.equal(result.report, "paint -> teal");
    assert.deepEqual(lines[1], {
      control: "initialize",
      sdkMcpServers: ["pi_subagents"],
      sdkMcpServerConfigs: {
        pi_subagents: { timeout: 2147483647, alwaysLoad: true },
      },
    });
    assert.deepEqual(
      lines.find((line) => "tools" in line),
      {
        tools: [
          "subagent_create",
          "subagent_message",
          "subagent_wait",
          "subagent_list",
          "subagent_stop",
          "subagent_ask",
        ],
      },
    );
    assert.deepEqual(
      lines.find((line) => "prompt" in line),
      { prompt: "paint" },
    );
  } finally {
    await executables.dispose();
  }
});

test("An unsupported Claude control request fails the run loudly", async () => {
  const executables = await installExecutables({
    claude: claudeFixture(`
onPrompt(async () => {
  write({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash" } });
});
`),
  });
  try {
    const run = spawnHarness(
      request("go"),
      claudeConfig,
      { system: "Go.", delegation: delegation() },
      () => undefined,
    );
    await assert.rejects(
      run.completion,
      /^Error: Claude sent an unsupported control request: can_use_tool$/,
    );
  } finally {
    await executables.dispose();
  }
});

test("A launch without delegation or system prompt omits MCP, bridge, and append flags", async () => {
  const claude = spawnHarness(
    request("inspect"),
    claudeConfig,
    {},
    () => undefined,
  );
  const claudeResult = await claude.completion;
  const claudeLines = stderrLines(claudeResult.stderr);
  const claudeInvocation = claudeLines[0] as {
    args: string[];
    noPrefix?: string;
  };
  assert.equal(claudeLines.length, 1);
  assert.equal(claudeInvocation.noPrefix, undefined);
  for (const flag of [
    "--append-system-prompt",
    "--tools",
    "--allowedTools",
    "--disallowedTools",
    "--strict-mcp-config",
    "--mcp-config",
  ])
    assert.equal(claudeInvocation.args.includes(flag), false, flag);

  const pi = spawnHarness(request("inspect"), piConfig, {}, () => undefined);
  const piResult = await pi.completion;
  const piInvocation = stderrLines(piResult.stderr)[0] as {
    args: string[];
    childRunId?: string;
  };
  assert.equal(piInvocation.args.includes("--extension"), false);
  assert.equal(piInvocation.args.includes("--append-system-prompt"), false);
  assert.equal(piInvocation.args.includes("--tools"), false);
  assert.equal(piInvocation.childRunId, runId);
});

test("A harness can accept another prompt after a settled turn", async () => {
  let turns = 0;
  let finishFirstTurn: () => void = () => undefined;
  const firstTurn = new Promise<void>((resolve) => {
    finishFirstTurn = resolve;
  });
  const run = spawnHarness(
    request("first"),
    {
      harness: "claude",
      model: "haiku",
      thinking: "low",
    },
    {
      system: "Reply briefly.",
      onTurnSettled: () => {
        turns += 1;
        if (turns === 1) {
          finishFirstTurn();
          return false;
        }
        return true;
      },
    },
    () => undefined,
  );
  try {
    await firstTurn;
    await run.send("second");
    const result = await run.completion;
    assert.equal(turns, 2);
    assert.equal(result.report, "second report");
    assert.equal(result.exitCode, 0);
  } finally {
    run.stop();
  }
});

test("A settled Pi harness accepts a second prompt", async () => {
  let turns = 0;
  let finishFirstTurn: () => void = () => undefined;
  const firstTurn = new Promise<void>((resolve) => {
    finishFirstTurn = resolve;
  });
  const run = spawnHarness(
    request("first"),
    piConfig,
    {
      system: "Reply briefly.",
      onTurnSettled: () => {
        turns += 1;
        if (turns === 1) {
          finishFirstTurn();
          return false;
        }
        return true;
      },
    },
    () => undefined,
  );
  try {
    await firstTurn;
    await run.send("second");
    const result = await Promise.race([
      run.completion,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Settled Pi harness did not resume")),
          500,
        ),
      ),
    ]);
    assert.equal(turns, 2);
    assert.equal(result.report, "second report");
    assert.equal(result.exitCode, 0);
  } finally {
    run.stop();
  }
});

test("agy gates startup and serializes active and reentrant sends", async (t) => {
  const bin = await installExecutables({
    agy: agyFixture(`
onPrompt(async (prompt) => {
  if (prompt === "first") {
    update({ sessionUpdate: "tool_call", toolCallId: "read1", name: "read_file", rawInput: { path: "fixture.txt" } });
    await sleep(50);
    update({ sessionUpdate: "tool_call_update", toolCallId: "read1", status: "completed", rawOutput: "fixture" });
    chunk("first ");
    chunk("report");
  } else chunk(prompt + " report");
});
`),
  });
  t.after(() => bin.dispose());
  const events: HarnessEvent[] = [];
  let turns = 0;
  let accepted: Promise<void> | undefined;
  let acceptedWhileActive = false;
  const run = spawnHarness(
    request("first"),
    agyConfig,
    {
      system: "must not be sent",
      onTurnSettled: () => {
        turns++;
        if (turns === 1) {
          assert.ok(acceptedWhileActive);
          accepted = Promise.all([accepted, run.send("reentrant")]).then(
            () => undefined,
          );
        }
        return true;
      },
    },
    (event) => {
      events.push(event);
      if (event.type === "tool_start")
        accepted = run.send("queued").then(() => {
          acceptedWhileActive = turns === 0;
        });
    },
  );
  t.after(() => run.stop());
  const result = await run.completion;
  await accepted;
  assert.equal(result.report, "reentrant report");
  assert.equal(turns, 3);
  assert.equal(result.finished, true);
  const [invocation, ...frames] = stderrLines(result.stderr);
  assert.deepEqual(invocation?.args, [
    "acp",
    "--stdio",
    "--dangerously-skip-permissions",
  ]);
  assert.deepEqual(
    frames.map((frame) => frame.method),
    [
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/set_mode",
      "session/prompt",
      "session/prompt",
      "session/prompt",
    ],
  );
  assert.deepEqual(frames[1], {
    method: "session/new",
    params: { cwd: process.cwd() },
    mcpServers: [],
  });
  assert.deepEqual(
    frames.slice(2, 5).map((frame) => frame.params),
    [
      {
        sessionId: "agy-fixture-session",
        configId: "model",
        value: "gemini-4-neon",
      },
      {
        sessionId: "agy-fixture-session",
        configId: "thought_level",
        value: "high",
      },
      { sessionId: "agy-fixture-session", modeId: "auto" },
    ],
  );
  assert.deepEqual(events.slice(0, 2), [
    {
      type: "tool_start",
      id: "read1",
      name: "read_file",
      input: { path: "fixture.txt" },
    },
    {
      type: "tool_end",
      id: "read1",
      name: "read_file",
      output: "fixture",
      isError: false,
    },
  ]);
  assert.deepEqual(
    events
      .filter((event) => event.type === "message")
      .map((event) => event.message.content),
    ["first report", "queued report", "reentrant report"].map((text) => [
      { type: "text", text },
    ]),
  );
  assert.deepEqual(
    events.find((event) => event.type === "usage"),
    {
      type: "usage",
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        contextTokens: 23,
        cumulative: false,
      },
    },
  );
});

test("A delegating agy child uses the scoped HTTP grant", async (t) => {
  const bin = await installExecutables({
    agy: agyFixture(`
onPrompt(async () => {
  const result = await mcp.call("subagent_list", {});
  if (result.isError) throw new Error(result.text);
  chunk(result.text);
});
`),
  });
  t.after(() => bin.dispose());
  const host = await createDelegationHost(
    operations({
      list: async (id) => ({ id }),
    }),
  );
  t.after(() => host.close());
  const grant = host.grant(runId);
  const run = spawnHarness(
    request("list"),
    agyConfig,
    { system: "ignored", delegation: grant },
    () => undefined,
  );
  t.after(() => run.stop());
  const result = await run.completion;
  assert.equal(result.report, JSON.stringify({ id: runId }));
  assert.deepEqual(stderrLines(result.stderr)[2]?.mcpServers, [
    {
      type: "http",
      name: "pi_subagents",
      url: host.url,
      headerNames: ["Authorization"],
    },
  ]);
});

for (const [name, source, resume, expected] of [
  [
    "rejected startup",
    `onRequest((frame) => { reject(frame, "authentication failed"); return true; });`,
    false,
    /agy initialize: authentication failed/,
  ],
  [
    "mismatched resume ID",
    `onRequest((frame) => {
    if (frame.method !== "session/resume") return false;
    respond(frame, { sessionId: "different-session" });
    return true;
  });`,
    true,
    /missing or mismatched ACP session ID/,
  ],
  [
    "unexpected permissions",
    `onPrompt(() => write({ method: "session/request_permission", id: 1, params: {} }));`,
    false,
    /Unexpected agy ACP request: session\/request_permission/,
  ],
  [
    "early exit",
    `onPrompt(() => process.exit(0));`,
    false,
    /agy exited with code 0 before reporting completion/,
  ],
] as const) {
  test(`agy fails on ${name}`, async (t) => {
    const bin = await installExecutables({ agy: agyFixture(source) });
    t.after(() => bin.dispose());
    const run = spawnHarness(
      {
        ...request("first", resume),
        agySessionId: resume ? "agy-fixture-session" : undefined,
      },
      agyConfig,
      { system: "ignored" },
      () => undefined,
    );
    t.after(() => run.stop());
    await assert.rejects(run.completion, expected);
  });
}

test("Malformed harness output rejects completion", async () => {
  const run = spawnHarness(
    request("malformed"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  await assert.rejects(run.completion, SyntaxError);
});

test("An unsolicited clean exit before settlement fails loudly", async () => {
  const run = spawnHarness(
    request("exit-unsettled"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  await assert.rejects(
    run.completion,
    /^Error: Harness exited with code 7 before reporting completion\n[^]*fatal: boom$/,
  );
});

test("A running harness accepts a steering message", async () => {
  const run = spawnHarness(
    request("wait"),
    piConfig,
    { system: "Wait." },
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  await run.send("continue");
  const result = await run.completion;
  assert.equal(result.report, "pi finished");
});

test("Stopping a harness terminates its process", async () => {
  const run = spawnHarness(
    request("wait"),
    claudeConfig,
    { system: "Wait." },
    () => undefined,
  );
  run.stop();
  const result = await run.completion;
  assert.equal(result.signal, "SIGTERM");
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("A Claude result settles only while no background task is live", () => {
  const state = createClaudeState();
  normalizeClaudeRecord(
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "build" }],
    },
    state,
  );
  assert.equal(
    normalizeClaudeRecord({ type: "result", result: "started" }, state).settled,
    false,
  );
  normalizeClaudeRecord(
    { type: "system", subtype: "background_tasks_changed", tasks: [] },
    state,
  );
  assert.equal(
    normalizeClaudeRecord({ type: "result", result: "finished" }, state)
      .settled,
    true,
  );
});

test("A Claude turn with a live background task settles on the result that follows the task", async () => {
  let turns = 0;
  const executables = await installExecutables({
    claude: claudeFixture(`
onPrompt(async () => {
  await write({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "build" }] });
  await write({ type: "system", subtype: "task_started", task_id: "build" });
  await result("started the build");
  await sleep(50);
  await write({ type: "system", subtype: "task_notification", task_id: "build" });
  await write({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await write({ type: "system", subtype: "init" });
  await result("build finished");
});
`),
  });
  try {
    const run = spawnHarness(
      request("build"),
      claudeConfig,
      {
        system: "Build.",
        onTurnSettled: () => {
          turns += 1;
          return true;
        },
      },
      () => undefined,
    );
    const result = await run.completion;
    assert.equal(turns, 1);
    assert.equal(result.report, "build finished");
    assert.equal(result.exitCode, 0);
  } finally {
    await executables.dispose();
  }
});

test("Claude turn errors carry the reported errors", () => {
  assert.deepEqual(
    normalizeClaudeRecord({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      errors: ["Reached maximum number of turns (3)"],
    }),
    {
      events: [],
      finalText: undefined,
      error: "Reached maximum number of turns (3)",
      settled: true,
    },
  );
  assert.deepEqual(
    normalizeClaudeRecord({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "API Error: 529 overloaded",
    }),
    {
      events: [],
      finalText: "API Error: 529 overloaded",
      error: "API Error: 529 overloaded",
      settled: true,
    },
  );
});

test("A rejected Pi prompt fails the run and stops the harness", async () => {
  const run = spawnHarness(
    request("reject"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  await assert.rejects(run.completion, /^Error: Authentication failed$/);
});

test("A Pi turn that ends with an error fails the run", async () => {
  const run = spawnHarness(
    request("pi-error"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  await assert.rejects(run.completion, /^Error: 529 overloaded$/);
});

test("A failed later turn rejects with that turn's error", async () => {
  let finishFirstTurn: () => void = () => undefined;
  const firstTurn = new Promise<void>((resolve) => {
    finishFirstTurn = resolve;
  });
  const run = spawnHarness(
    request("first"),
    piConfig,
    {
      system: "Inspect.",
      onTurnSettled: () => {
        finishFirstTurn();
        return false;
      },
    },
    () => undefined,
  );
  await firstTurn;
  await run.send("pi-error");
  await assert.rejects(run.completion, /^Error: 529 overloaded$/);
});

test("A Pi turn that recovers after a retried error completes", async () => {
  const run = spawnHarness(
    request("pi-retry"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  const result = await run.completion;
  assert.equal(result.report, "recovered");
  assert.equal(result.finished, true);
});

test("Pi dialog requests are answered as cancelled", async () => {
  const run = spawnHarness(
    request("dialog"),
    piConfig,
    { system: "Inspect." },
    () => undefined,
  );
  const result = await run.completion;
  assert.deepEqual(JSON.parse(result.report), {
    type: "extension_ui_response",
    id: "ui-1",
    cancelled: true,
  });
});

test("Stopping a harness kills its process group after the grace period", async () => {
  let grandchild = 0;
  const run = spawnHarness(
    request("group"),
    piConfig,
    { system: "Inspect." },
    (event) => {
      if (event.type === "message") grandchild = Number(event.message.content);
    },
  );
  while (!grandchild) await new Promise((resolve) => setTimeout(resolve, 5));
  const started = Date.now();
  run.stop();
  const result = await run.completion;
  assert.equal(result.signal, "SIGKILL");
  assert.ok(Date.now() - started >= 4900);
  while (alive(grandchild))
    await new Promise((resolve) => setTimeout(resolve, 5));
});

test("Writing to a harness that closed its input rejects instead of crashing", async () => {
  const run = spawnJsonlProcess(
    { command: "sh", args: ["-c", "exec 0<&-; sleep 1"], cwd: process.cwd() },
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(run.send({ value: "x".repeat(200000) }), /EPIPE/);
  await assert.rejects(run.send({ value: "again" }), /EPIPE/);
  run.stop();
  await run.completion;
});

test("Root process exit kills live harness process groups", async () => {
  const processModule = new URL(
    "../extensions/pi-subagents/process.ts",
    import.meta.url,
  ).href;
  const root = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import { spawnJsonlProcess } from ${JSON.stringify(processModule)};
const run = spawnJsonlProcess({ command: "sh", args: ["-c", "trap '' TERM; sleep 1000 & wait"], cwd: process.cwd() }, () => undefined);
process.stdout.write(String(run.pid) + "\\n", () => { throw new Error("root crashed"); });`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let output = "";
  root.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const exitCode = await new Promise<number | null>((resolve) =>
    root.once("close", resolve),
  );
  const harness = Number(output.trim());
  const deadline = Date.now() + 2000;
  while (alive(harness) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const survived = alive(harness);
  if (survived) process.kill(-harness, "SIGKILL");
  assert.equal(exitCode, 1);
  assert.ok(harness > 0);
  assert.equal(survived, false);
});
