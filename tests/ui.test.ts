import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { HarnessEvent } from "../extensions/pi-subagents/harness.ts";
import type { AgentRunSnapshot } from "../extensions/pi-subagents/runtime.ts";
import {
  activeAgentTree,
  renderAgentTree,
  renderRunDetails,
  renderRunLine,
  renderViewport,
  type AgentTreeTheme,
} from "../extensions/pi-subagents/ui.ts";

const theme: AgentTreeTheme = {
  accent: (text) => text,
  dim: (text) => text,
  error: (text) => text,
  muted: (text) => text,
  success: (text) => text,
  warning: (text) => text,
  bold: (text) => text,
};

function run(
  value: Partial<AgentRunSnapshot> & Pick<AgentRunSnapshot, "id">,
): AgentRunSnapshot {
  return {
    runId: value.runId ?? value.id,
    id: value.id,
    parentRunId: value.parentRunId,
    harness: value.harness ?? "claude",
    model: value.model ?? "haiku",
    thinking: value.thinking ?? "medium",
    pid: value.pid ?? 100,
    status: value.status ?? "idle",
    question: value.question,
    startedAt: value.startedAt ?? 1000,
    endedAt: value.endedAt,
    usage: value.usage ?? {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 300,
      cacheWriteTokens: 100,
      contextTokens: 1600,
      costUsd: 0.12,
    },
    events: value.events ?? [],
    session: value.session ?? "session.jsonl",
    report: value.report,
    error: value.error,
  };
}

function message(text: string): HarnessEvent {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      value: {},
    },
  };
}

test("Agent tree renders hierarchy, metadata, usage, and start order", () => {
  const runs = [
    run({
      id: "worker",
      model: "opus",
      thinking: "high",
      status: "running",
      startedAt: 1000,
    }),
    run({
      id: "later",
      parentRunId: "worker",
      model: "sonnet",
      startedAt: 3000,
      endedAt: 5000,
    }),
    run({
      id: "earlier",
      parentRunId: "worker",
      startedAt: 2000,
      endedAt: 4000,
      events: [message("scout note")],
    }),
  ];
  const lines = renderAgentTree(runs, 120, theme, 61000);
  assert.equal(lines.length, 4);
  assert.match(lines[0] ?? "", /total: 3  ended: 2/);
  assert.match(
    lines[1] ?? "",
    /\[>\] worker claude\/opus think:high 01:00 ctx 1.6k \| in 1.0k.*\$0.12/,
  );
  assert.match(
    lines[2] ?? "",
    /\+-- \[ok\] earlier claude\/haiku think:medium .*ctx 1.6k \| in 1.0k.*\$0.12/,
  );
  assert.match(lines[3] ?? "", /`-- \[ok\] later claude\/sonnet think:medium/);
  assert.ok(lines.every((line) => !line.includes("scout note")));
});

test("Active agent tree retains cumulative session totals", () => {
  const runs = [
    run({ id: "idle" }),
    run({ id: "failed", status: "failed" }),
    run({ id: "stopped", status: "stopped" }),
    run({ id: "active", status: "running" }),
  ];
  const lines = renderAgentTree(runs, 120, theme, 5000, "active");
  assert.match(
    lines[0] ?? "",
    /total: 4  ended: 3  tokens: 6.4k  cost: \$0.48/,
  );
  assert.ok(lines.some((line) => line.includes("[>] active claude/haiku")));
  assert.ok(lines.every((line) => !line.includes("idle")));
  assert.ok(lines.every((line) => !line.includes("failed")));
  assert.ok(lines.every((line) => !line.includes("stopped")));
});

test("Agent tree keeps three recent one-line activities including subagent_create", () => {
  const events: HarnessEvent[] = [
    message("first output"),
    message("second output"),
    {
      type: "tool_start",
      id: "read",
      name: "Read",
      input: { file_path: "src/very-long-file.ts" },
    },
    {
      type: "tool_end",
      id: "read",
      name: "Read",
      output: "contents",
      isError: false,
    },
    {
      type: "tool_start",
      id: "create",
      name: "subagent_create",
      input: {
        id: "code",
        harness: "claude",
        model: "haiku",
        thinking: "low",
        prompt: "Inspect",
      },
    },
    message("fourth output"),
  ];
  const lines = renderAgentTree(
    [run({ id: "worker", status: "running", events })],
    64,
    theme,
    5000,
  );
  assert.ok(lines.some((line) => line.includes("... 2 earlier events")));
  assert.ok(lines.some((line) => line.includes("Read src/very-long")));
  assert.ok(
    lines.some((line) =>
      line.includes('subagent_create code claude/haiku think:low "Inspect"'),
    ),
  );
  assert.ok(lines.some((line) => line.includes('"fourth output"')));
  assert.ok(lines.every((line) => visibleWidth(line) <= 64));
  assert.ok(lines.every((line) => !line.includes("first output")));
});

test("Active tree includes idle children only under running roots", () => {
  const runs = [
    run({ id: "old" }),
    run({ id: "worker", status: "running" }),
    run({ id: "scout", parentRunId: "worker" }),
  ];
  assert.deepEqual(
    activeAgentTree(runs).map((candidate) => candidate.id),
    ["worker", "scout"],
  );
  assert.deepEqual(
    activeAgentTree(
      runs.map((candidate) => ({ ...candidate, status: "idle" })),
    ),
    [],
  );
});

test("Run line and details render status, elapsed, usage, session, and report", () => {
  const idle = run({
    id: "scout",
    pid: 4242,
    startedAt: 1000,
    endedAt: 61000,
    session: "/sessions/scout.jsonl",
    report: "First line\nSecond line",
    events: [message("looking")],
  });
  assert.equal(
    renderRunLine(idle, theme, 90000),
    "[ok] scout (claude/haiku think:medium) [idle] 01:00 ctx 1.6k | in 1.0k | out 200 | cache 400 | $0.12 First line",
  );
  const waiting = run({
    id: "worker",
    status: "waiting",
    question: "Which branch?",
    startedAt: 1000,
  });
  assert.equal(
    renderRunLine(waiting, theme, 4000),
    "[?] worker (claude/haiku think:medium) [waiting] 00:03 ctx 1.6k | in 1.0k | out 200 | cache 400 | $0.12",
  );
  const details = renderRunDetails(idle, theme, 90000).split("\n");
  assert.deepEqual(details.slice(0, 2), [
    "[ok] scout [idle]",
    "harness: claude/haiku think:medium",
  ]);
  assert.ok(details.includes("pid: 4242"));
  assert.ok(details.includes("session: /sessions/scout.jsonl"));
  assert.ok(details.includes('   "looking"'));
  assert.deepEqual(details.slice(-3), ["report:", "First line", "Second line"]);
  assert.ok(
    renderRunDetails(waiting, theme, 4000).includes("question: Which branch?"),
  );
});

test("agy details show a pending session and the exact ACP ID", () => {
  const neon = {
    ...run({
      id: "neon",
      harness: "agy",
      model: "gemini-4-neon",
      thinking: "high",
      status: "running",
    }),
    session: undefined,
  };
  assert.match(renderRunDetails(neon, theme, 4000), /session: pending/);
  assert.match(
    renderRunDetails({ ...neon, session: "agy-fixture-session" }, theme, 4000),
    /session: agy-fixture-session/,
  );
});

test("Viewport clamps the top line and wraps long lines", () => {
  const text = ["a", "b".repeat(12), "c", "d"].join("\n");
  assert.deepEqual(renderViewport(text, 0, 2, 6), {
    lines: ["a", "bbbbbb"],
    top: 0,
    total: 5,
  });
  assert.deepEqual(renderViewport(text, 99, 2, 6), {
    lines: ["c", "d"],
    top: 3,
    total: 5,
  });
  assert.equal(renderViewport(text, -5, 2, 6).top, 0);
});
