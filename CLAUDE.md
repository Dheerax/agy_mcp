# agy-mcp-bridge — Claude Code Context

## What This Is
An MCP server that lets Claude Code control the Antigravity CLI (`agy`) via a PTY bridge.
Registered in `~/.claude.json` (user scope) as `agy-mcp-bridge`.

Binary: `C:\Users\dheer\AppData\Local\agy\bin\agy.exe`
Events log: `C:\Users\dheer\.agy-mcp-events.jsonl`
Bridge logs: `C:\Users\dheer\.agy-bridge\logs\bridge.log`
Checkpoints: `C:\Users\dheer\.agy-bridge\checkpoints\`

---

## Step 0 — Classify before you delegate

Before starting any agy session, call `agy_classify(task)` to decide:
- `should_delegate`: false → do it yourself instead
- `recommended_model`: flash or pro
- `delegation_strategy`: single_session or multi_session

Flash = scanning, reading, boilerplate, running tests, summarising, mechanical refactors.
Pro = architecture, debugging reasoning, security features, performance, multi-step logic.
No-delegate = git ops, package management, single-line edits, shell commands.

---

## The Async Workflow (IMPORTANT — never poll)

### Step 1 — Start session(s)
```
agy_start(task, workdir?, model?, contract?) → { session_id, events_log_path }
```
Returns immediately. Session runs in background.

**With model selection:**
```
agy_start("Generate logo", "S:/project", "flash")
```
Models: `"flash"` | `"pro"` | `"auto"` (auto checks `/usage` first)

**With a contract:**
```
agy_start("Refactor auth module", "S:/project", "pro", {
  max_duration_seconds: 300,
  allowed_paths: ["S:/project/src/auth"],
  max_files_created: 5,
  success_pattern: "refactor complete"
})
```

### Step 2 — Start Monitor (NOT PowerShell run_in_background)
Use the **Monitor tool** with `tail -f`. This keeps you in the turn so you can react to agy's prompts:
```
command:     tail -n 0 -f "C:/Users/dheer/.agy-mcp-events.jsonl"
description: "agy session events (idle, waiting_input, done, stale)"
persistent:  true
```
ONE Monitor covers ALL sessions. Start it once after your first `agy_start`.

**Why not PowerShell `run_in_background`?** `Get-Content -Wait` never exits, so the harness
never fires its "done" notification. Claude's turn ends and nothing wakes it up.
Monitor fires on **each output line** — every event is a notification.

### Step 3 — Stay in the turn; wait for Monitor notifications
You stay in the turn (stop button is visible). This is correct — agy may need your input
(implementation plan review, y/n prompts, etc.). Do not end your turn prematurely.

### Step 4 — Handle each Monitor notification
Parse event: `{ session_id, task, status, timestamp }`

- `status: "idle"` → task finished. `agy_read(session_id)` once, then `agy_kill`.
- `status: "waiting_input"` → agy needs your answer. **Always `agy_read` first**, then:
  - Implementation plan / review → read it, evaluate, `agy_send("y<enter>")` to approve or send corrections. **Do not blindly approve.**
  - y/n prompt → send `"y<enter>"` or `"n<enter>"`
  - Numbered menu → send the choice + `"<enter>"`
- `status: "done"` → process exited. `agy_read` for final output, `agy_kill`.
- `status: "stale"` → no output for 45s. `agy_health`, then `agy_interrupt` if hung.
- `status: "contract_violated"` → `agy_health` for violation details.

### Step 5 — Clean up
```
agy_kill(session_id)
```
Always kill when done to free memory and file watchers. Stop the Monitor (TaskStop) once all sessions are done.

---

## Multi-Session Parallel Pattern

```
// Score tasks first
agy_classify("scan all TODO comments")         → flash, single
agy_classify("redesign the auth flow")         → pro, single

// Batch start (handles concurrency + dependencies automatically)
session_ids = agy_batch([
  { task: "Scan for TODO comments", workdir: "S:/project" },
  { task: "Write tests for utils.ts", workdir: "S:/project" },
  { task: "Refactor auth module", workdir: "S:/project", model: "pro", depends_on: "task_1" }
])
// session_ids[0] = scan session, [1] = test session, [2] = auth (waits for [1] to complete)

// Start watcher (once)
PowerShell("Get-Content ... -Wait", run_in_background: true)

// Do your own work in parallel
Edit("src/types.ts", ...)

// [Notified] — event: session_ids[0] idle
agy_read(session_ids[0])
agy_kill(session_ids[0])

// [Notified] — session_ids[1] waiting_input
agy_read(session_ids[1])
agy_send("1<enter>", session_ids[1])

// [Notified] — session_ids[2] idle (auto-started after task_1 finished)
agy_read(session_ids[2])
agy_kill(session_ids[2])
```

---

## Contracts & Interruption

**Interrupt mid-task:**
```
agy_interrupt("off-track: creating too many files", session_id)
→ { success: true, output: "...", reason: "..." }
```

**Save a checkpoint without interrupting:**
```
agy_checkpoint(session_id)
→ { checkpoint_id, elapsed_seconds, file_changes, operations, contract_status }
```

**Retry a failed/interrupted session:**
```
agy_retry(checkpoint_id, "focus only on the login component")
→ { session_id, task }  ← new session, continues from checkpoint context
```

**List all checkpoints:**
```
agy_list_checkpoints()
→ [{ checkpoint_id, task, timestamp, file_changes, operations }]
```

---

## Health & Context

```
agy_health(session_id?)
→ {
    status, uptime_seconds, last_activity_seconds_ago,
    output_line_count, recovery_attempts,
    contract_violations: [{ rule, detail, timestamp }],
    file_changes_count, operation_log_count
  }
```

```
agy_context(session_id?, last_n?)
→ {
    operation_log: [{ timestamp, type, target, summary }],
    file_changes: [{ path, type, timestamp }]
  }
```

```
agy_diff(filepath, session_id?)
→ { path, tracked, change_type, change_timestamp, current_line_count }
```

---

## Usage & Model Routing

```
agy_usage(session_id?)
→ {
    flash: { used, remaining, limit },
    pro:   { used, remaining, limit },
    recommended_model: "flash" | "pro",
    raw: "..."   ← raw CLI output (useful if parsing fails)
  }
```
Result cached for 60s. Sends `/usage` to the running session and parses the output.

---

## Logs

```
agy_logs(session_id?, last_n?)
→ { logs: [{ timestamp, level, event, session_id, tool, ... }] }
```

Set `AGY_DEBUG=true` in the environment to also write raw PTY output to
`~/.agy-bridge/logs/{session_id}.raw.log`.

---

## Configuration

```
agy_mode(mode?)
→ { mode: "on" | "off" }
```
Toggle delegation on/off. When `mode="off"`, `agy_start` rejects all sessions.

```
agy_config(effort_level?)
→ { mode, effort_level }
```
Adjust delegation aggressiveness. Persisted to `~/.agy-bridge/config.json`.
- `low` — aggressive: most generation tasks go to agy; short tasks don't get a no-delegate nudge
- `medium` — balanced default
- `high` — conservative: Claude handles borderline tasks; requires score ≥ 3 to delegate

```
agy_setup()
→ { status: "configured" | "already_configured", path }
```
One-time install: writes a minimal agy-mcp-bridge block to `~/.claude/CLAUDE.md`.
Safe to call multiple times.

---

## Full Tool Reference

| Tool | Required | Optional | Notes |
|------|----------|----------|-------|
| `agy_start` | `task` | `workdir`, `model`, `contract` | Fires immediately |
| `agy_read` | — | `session_id` | Call once after notification |
| `agy_send` | `input` | `session_id` | Use `<enter>`, `<ctrl-c>`, etc. |
| `agy_command` | `command` | `session_id` | Auto-submits with Enter |
| `agy_status` | — | `session_id` | Quick status check |
| `agy_kill` | — | `session_id` | Always kill when done |
| `agy_list` | — | — | All sessions |
| `agy_switch` | `session_id` | — | Change active session |
| `agy_active` | — | — | Current active session |
| `agy_health` | — | `session_id` | Full health report |
| `agy_context` | — | `session_id`, `last_n` | Op log + file changes |
| `agy_diff` | `filepath` | `session_id` | File change metadata |
| `agy_interrupt` | `reason` | `session_id` | Ctrl+C + return buffer |
| `agy_checkpoint` | — | `session_id` | Save snapshot, no interrupt |
| `agy_retry` | `checkpoint_id` | `continuation_hint` | New session from checkpoint |
| `agy_list_checkpoints` | — | — | All saved checkpoints |
| `agy_usage` | — | `session_id` | Quota info (60s cache) |
| `agy_classify` | `task` | — | Pre-flight delegation check |
| `agy_batch` | `tasks[]` | — | Multi-session start |
| `agy_batch_status` | `session_ids[]` | — | Bulk health check |
| `agy_logs` | — | `session_id`, `last_n` | Structured log entries |
| `agy_mode` | — | `mode` | Get/set "on"\|"off" delegation toggle |
| `agy_config` | — | `effort_level` | Get/set "low"\|"medium"\|"high" delegation aggressiveness |
| `agy_setup` | — | — | Write minimal CLAUDE.md snippet for first-time install |

Special keys in `agy_send`:
`<enter>` `<ctrl-c>` `<tab>` `<up>` `<down>` `<left>` `<right>` `<esc>` `<backspace>`

---

## MCP Registration

Written by `claude mcp add -s user` to `~/.claude.json`:
```json
{
  "mcpServers": {
    "agy-mcp-bridge": {
      "command": "C:/nvm4w/nodejs/node.exe",
      "args": ["S:/Projects/agy-mcp/dist/index.js"]
    }
  }
}
```
Verify: `claude mcp list` → `agy-mcp-bridge: … ✓ Connected`

Build after changes: `cd S:/Projects/agy-mcp && npm run build`

---

## Project Structure

```
S:/Projects/agy-mcp/
├── src/
│   ├── index.ts       ← MCP server bootstrap
│   ├── pty-bridge.ts  ← PTY session manager, lifecycle, contracts, batch
│   ├── tools.ts       ← Tool schemas + call handlers
│   ├── types.ts       ← Shared TypeScript types
│   ├── logger.ts      ← Structured logging + bridge.log
│   ├── classifier.ts  ← Task delegation classifier (respects effort_level)
│   ├── config.ts      ← Config read/write (~/.agy-bridge/config.json)
│   └── checkpoint.ts  ← Checkpoint persistence
├── dist/              ← Compiled JS (npm run build)
├── CLAUDE.md          ← This file
└── README.md          ← User-facing documentation
```
