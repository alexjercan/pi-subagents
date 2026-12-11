import type {
  HarnessConfig,
  HarnessEvent,
  HarnessLaunchOptions,
  HarnessRequest,
  HarnessRun,
} from "../harness.ts";
import { spawnJsonlProcess } from "../process.ts";
import { number, record, string } from "../protocol.ts";

type AgyConfig = Extract<HarnessConfig, { harness: "agy" }>;

interface PendingRequest {
  id: number;
  method: string;
  resolve(result: Record<string, unknown>): void;
  reject(error: Error): void;
}

interface Turn {
  text: string;
  contextTokens?: number;
  tools: Map<string, string>;
}

function sessionUpdate(
  turn: Turn,
  update: Record<string, unknown>,
  onEvent: (event: HarnessEvent) => void,
): void {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const content = record(update.content);
      if (content?.type === "text") turn.text += string(content.text) ?? "";
      break;
    }
    case "usage_update":
      turn.contextTokens = number(update.used);
      break;
    case "tool_call": {
      const id = string(update.toolCallId);
      if (!id || turn.tools.has(id)) break;
      const name = string(update.name) ?? string(update.title) ?? "unknown";
      turn.tools.set(id, name);
      onEvent({
        type: "tool_start",
        id,
        name,
        input: update.rawInput ?? update.args,
      });
      break;
    }
    case "tool_call_update": {
      if (update.status !== "completed" && update.status !== "failed") break;
      const id = string(update.toolCallId);
      if (!id) break;
      const name = turn.tools.get(id);
      if (name === undefined) break;
      turn.tools.delete(id);
      onEvent({
        type: "tool_end",
        id,
        name,
        output: update.rawOutput ?? update.content,
        isError: update.status === "failed",
      });
      break;
    }
  }
}

function reportTurn(
  turn: Turn,
  result: Record<string, unknown>,
  onEvent: (event: HarnessEvent) => void,
): void {
  if (turn.text) {
    const value = {
      role: "assistant",
      content: [{ type: "text", text: turn.text }],
    };
    onEvent({ type: "message", message: { ...value, value } });
  }
  const usage = record(result.usage);
  if (usage)
    onEvent({
      type: "usage",
      usage: {
        inputTokens: number(usage.inputTokens) ?? 0,
        outputTokens: number(usage.outputTokens) ?? 0,
        cacheReadTokens: number(usage.cachedReadTokens) ?? 0,
        cacheWriteTokens: number(usage.cachedWriteTokens) ?? 0,
        contextTokens: turn.contextTokens,
        cumulative: false,
      },
    });
}

export function spawnAgyHarness(
  request: Pick<HarnessRequest, "cwd" | "prompt" | "resume" | "agySessionId">,
  config: AgyConfig,
  options: Pick<
    HarnessLaunchOptions,
    "delegation" | "onTurnSettled" | "onSessionId"
  >,
  onEvent: (event: HarnessEvent) => void,
): HarnessRun {
  if (request.resume && !request.agySessionId)
    throw new Error("Cannot resume agy without its ACP session ID");
  const http = options.delegation?.http();
  const mcpServers = http
    ? [
        {
          type: "http",
          name: "pi_subagents",
          url: http.url,
          headers: [{ name: "Authorization", value: http.authorization }],
        },
      ]
    : [];
  const queue = [request.prompt];
  let nextId = 0;
  let pending: PendingRequest | undefined;
  let sessionId: string | undefined;
  let turn: Turn | undefined;
  let ready = false;
  let pumping = false;
  let finished = false;
  let stopped = false;
  let failure: Error | undefined;
  let report = "";

  const redact = (text: string) =>
    http ? text.replaceAll(http.authorization, "<redacted>") : text;
  const rejectPending = (error: Error) => {
    const current = pending;
    pending = undefined;
    current?.reject(error);
  };
  const fail = (error: unknown) => {
    if (stopped || failure) return;
    failure = new Error(
      redact(error instanceof Error ? error.message : String(error)),
    );
    queue.length = 0;
    rejectPending(failure);
    child.stop();
  };

  const child = spawnJsonlProcess(
    {
      command: "agy",
      args: ["acp", "--stdio", "--dangerously-skip-permissions"],
      cwd: request.cwd,
    },
    (value) => {
      if (stopped || failure) return;
      const frame = record(value);
      if (frame?.jsonrpc !== "2.0") return fail("Malformed agy ACP frame");
      if (typeof frame.method === "string") {
        if (frame.id !== undefined)
          return fail(`Unexpected agy ACP request: ${frame.method}`);
        if (frame.method === "session/update" && turn) {
          const params = record(frame.params);
          const update = record(params?.update);
          if (params?.sessionId === sessionId && update)
            sessionUpdate(turn, update, onEvent);
        }
        return;
      }
      if (!pending || frame.id !== pending.id)
        return fail("Unmatched agy ACP response");
      const current = pending;
      pending = undefined;
      const error = record(frame.error);
      const result = record(frame.result);
      if (error)
        current.reject(
          new Error(
            `agy ${current.method}: ${string(error.message) ?? "RPC error"}`,
          ),
        );
      else if (result) current.resolve(result);
      else
        current.reject(new Error(`Malformed agy ${current.method} response`));
    },
  );

  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (stopped || finished || failure) {
        reject(failure ?? new Error("agy ACP session is closed"));
        return;
      }
      const id = ++nextId;
      pending = { id, method, resolve, reject };
      void child.send({ jsonrpc: "2.0", id, method, params }).catch(fail);
    });

  const pump = async () => {
    if (!ready || pumping || stopped || finished || failure) return;
    pumping = true;
    try {
      while (queue.length && !stopped && !failure) {
        const prompt = queue.shift()!;
        turn = { text: "", tools: new Map() };
        const result = await rpc("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: prompt }],
        });
        if (stopped) return;
        if (result.stopReason !== "end_turn")
          throw new Error(
            `agy prompt stopped: ${string(result.stopReason) ?? "missing stop reason"}`,
          );
        report = turn.text;
        reportTurn(turn, result, onEvent);
        turn = undefined;
        const mayClose = options.onTurnSettled?.() ?? true;
        if (mayClose && !queue.length && !stopped) {
          finished = true;
          child.end();
        }
      }
    } finally {
      pumping = false;
    }
  };

  const start = async () => {
    const initialized = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    if (initialized.protocolVersion !== 1)
      throw new Error("agy did not negotiate ACP protocol version 1");
    const opened = await rpc(
      request.resume ? "session/resume" : "session/new",
      {
        cwd: request.cwd,
        mcpServers,
        ...(request.resume ? { sessionId: request.agySessionId } : {}),
      },
    );
    sessionId = string(opened.sessionId);
    if (!sessionId || (request.resume && sessionId !== request.agySessionId))
      throw new Error("agy returned a missing or mismatched ACP session ID");
    options.onSessionId?.(sessionId);
    for (const [configId, value] of [
      ["model", config.model],
      ["thought_level", config.thinking],
    ]) {
      const result = await rpc("session/set_config_option", {
        sessionId,
        configId,
        value,
      });
      const applied =
        Array.isArray(result.configOptions) &&
        result.configOptions.some((item) => {
          const option = record(item);
          return option?.id === configId && option?.currentValue === value;
        });
      if (!applied) throw new Error(`agy did not apply ${configId}: ${value}`);
    }
    await rpc("session/set_mode", { sessionId, modeId: "auto" });
    ready = true;
    await pump();
  };
  void start().catch(fail);

  return {
    pid: child.pid,
    send: async (message) => {
      if (stopped || finished || failure)
        throw failure ?? new Error("agy ACP session is closed");
      queue.push(message);
      void pump().catch(fail);
    },
    stop: () => {
      stopped = true;
      queue.length = 0;
      rejectPending(new Error("agy ACP session was stopped"));
      child.stop();
    },
    completion: child.completion.then(
      (result) => {
        const stderr = redact(result.stderr);
        const phase =
          turn || !ready
            ? "before reporting completion"
            : "while waiting for child updates";
        const exitError = new Error(
          `agy exited with ${result.signal ?? `code ${result.exitCode}`} ${phase}${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
        );
        rejectPending(exitError);
        if (failure) throw failure;
        if (!finished && !stopped && result.signal === null) throw exitError;
        return { ...result, stderr, finished, report };
      },
      (error: Error) => {
        rejectPending(error);
        throw failure ?? error;
      },
    ),
  };
}
