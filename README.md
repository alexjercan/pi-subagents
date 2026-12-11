# pi-subagents

A Pi extension that runs observable, controllable sub-agents on the Pi,
Claude Code, and agy harnesses. The root Pi session shows a live tree of every run:
harness, model, thinking level, elapsed time, usage, and recent activity.

## Quickstart

```console
pi -e ./extensions/pi-subagents/index.ts
```

The model catalog loads from `~/.pi/agent/subagents.yaml`. When the project is
trusted and `.pi/subagents.yaml` exists, the project catalog replaces the user
catalog completely (including when empty). Untrusted projects ignore
`.pi/subagents.yaml`. `examples/subagents.yaml` defines a starter catalog across
Claude and Pi models.

## Tools

The root Pi session and child subagents use the same subagent tool schemas. agy
prefixes the tool names with `mcp_pi_subagents_`.

- `subagent_create(id, harness, model, thinking, prompt)` starts a direct child
  from the active model catalog and returns at once. The `id` is unique among
  the caller's direct children. `thinking` must be supported by `harness`.
- `subagent_message(id, message)` answers a waiting child's question, sends a
  message to a running child, or resumes an idle child with a new prompt.
  For a running agy child, the message queues for the next turn. It does not
  steer the active turn.
- `subagent_wait(ids?)` blocks without a time limit until a direct child in
  `ids` (default all) becomes idle, waiting, stopped, or failed, then returns
  those notices. Progress keepalives run every 30 seconds.
- `subagent_list()` lists the configured models in the active catalog and the
  caller's direct children that are running, waiting, or idle, with the report
  of each idle child.
- `subagent_stop(id)` stops a live or idle direct child and its subtree.
- `subagent_ask(prompt)` is available to children only. It asks the owner a
  question and blocks until the owner answers through `subagent_message`.

Reports and questions reach the owner when the owner ends its turn or calls
`subagent_wait`. A child must never sleep or poll; it waits with
`subagent_wait`, or it asks its owner with `subagent_ask` or by ending its turn
with the question. A notice that `subagent_wait` returned is not delivered
again at turn end. The root session has no owner, so `subagent_ask` is not
registered there; a root child's question wakes the root model instead.

## Statuses

- `running`: the harness process is live. It works on a turn or waits for its
  own children or background tasks.
- `waiting`: the child called `subagent_ask` and blocks until its owner
  answers.
- `idle`: the turn settled with no live children, no live background tasks,
  and no pending notices. The process exited and the session is kept.
- `stopped`: `subagent_stop` ended the run, or its owner was stopped.
- `failed`: the harness exited abnormally, a turn ended with an error, or a
  notice could not be delivered.

An idle run keeps its run id, grant, harness configuration (`harness`, `model`,
`thinking`), and session. `subagent_message` on an idle run respawns the
harness with its session: Claude with `--resume <runId>`, Pi with
`--session-id <runId> --session-dir <dir>`, and agy with ACP `session/resume`
and the exact agy session ID. The next report arrives the same way as the
first. Messages to stopped and failed runs are rejected.

## Sessions

Every run has a session that survives idle periods and can be inspected:

- Claude: `~/.claude/projects/<encoded cwd>/<runId>.jsonl`, where the encoded
  cwd replaces every character outside `A-Za-z0-9` with `-`.
- Pi: `~/.pi/agent/subagents/<encoded cwd>/`, where the encoded cwd replaces
  every character outside `A-Za-z0-9._-` with `-`. The session file name ends
  with `_<runId>.jsonl`.
- agy: an opaque, server-issued ACP session ID distinct from the run ID.

`/subagent-show` prints the session path or ID of a root run.

## Transports

All children receive scoped MCP delegation for the active catalog and keep
direct-owner scoping on `message`, `wait`, `list`, `stop`, and `ask`.

Claude children receive the tools as an SDK MCP server named `pi_subagents`
over the child's own stdio control frames. The runtime sends an `initialize`
control request before the first prompt, answers `mcp_message` requests through
an in-memory MCP transport, and sets `CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1` so the
child sees bare tool names. Claude children run with
`--permission-mode bypassPermissions`, `--strict-mcp-config`, and disallow
`Task`, `Agent`, and `AskUserQuestion`. No HTTP server, `--mcp-config`, or
Bearer grant is involved for Claude.

Pi children load `bridge.ts` as an extension and call the tools over the
runtime's HTTP MCP host with a per-run Bearer grant. Every Pi child carries
`PI_SUBAGENTS_RUN_ID`, and the root extension skips its runtime, tools, and
commands when that variable is set.

agy children use ACP over stdio and receive `pi_subagents` as a session-local
HTTP MCP server with a Bearer grant in `session/new` or `session/resume`. This
does not change global MCP settings. The harness selects the model, thinking
level, and `auto` mode before the first prompt and sends one prompt at a time.

**Permission warning:** Claude runs with `--permission-mode bypassPermissions`
and agy runs with `--dangerously-skip-permissions` as well as `auto` mode.
Use them only where their default tool access is acceptable.

Background tasks stay enabled for Claude children. A `result` settles the turn
only when the live set reported by `background_tasks_changed` is empty, so a
child that started a background build keeps running until the task
notification and the following `result`. The runtime sets
`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`.

## Telemetry

The runtime appends a `pi-subagents` entry to the root session for every
lifecycle step: `create`, `resume`, `message`, `ask`, `answer`, `wait`, `stop`,
`idle`, and `failed`. Each entry carries the run id, child id, owner run id,
harness, model, thinking level, a copy of the usage at that moment, the pid,
the session path or ID when known, and the prompt, message, question, notices,
report, or error as `text`.
Entries are stored in the session file and excluded from model context.

## Commands

- `/subagent-list` prints one line per root child: status, id, harness/model
  and thinking level, elapsed time, usage, and the first report line of an idle
  run.
- `/subagent-show <id>` shows the snapshot, pid, session path or ID, usage,
  question, recent events, and full report in a scrollable view.
- `/subagent-create <harness> <model> <thinking> <id> <prompt>` creates a root
  run. Its reports wake the root model like model-created runs.
- `/subagent-message <id> <text>` answers, messages, or resumes a root run.
- `/subagent-stop <id>` stops a root run and its subtree.

When the id is missing and a UI is available, the command opens a selector over
the running, waiting, and idle root children. In RPC mode `/subagent-show`
prints the details as a notification.

## Configuration

```yaml
agents:
  - harness: claude
    model: opus
    description: Best used for complex coding and coordination.
  - harness: pi
    model: qwen/Qwen3.5-9B
    description: Best used for simple tasks.
  - harness: agy
    model: gemini-4-neon
```

- `harness` (required) is `pi`, `claude`, or `agy`.
- `model` (required) is the harness model id. Use the base model id for agy,
  such as `gemini-4-neon`, and pass the effort in `thinking` when creating a
  child.
- `description` (optional) is a non-empty string shown to owners in
  `subagent_list`.
- `(harness, model)` pairs must be unique within a file.

Supported `thinking` values on create:

- `pi`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`
- `claude`: `low`, `medium`, `high`, `xhigh`, `max`
- `agy`: `low`, `medium`, `high`, `xhigh` (agy must also support the selected
  level for the selected model)

Pi and Claude receive internal delegation guidance via
`--append-system-prompt`, keeping each harness's default system prompt and tool
set. agy does not inject delegation guidance.

## Development

```console
npm install
npm run check
nix flake check
```
