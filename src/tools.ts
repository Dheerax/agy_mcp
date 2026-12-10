import fs from 'fs';
import path from 'path';
import os from 'os';
import { PTYBridge } from './pty-bridge.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { classifyTask } from './classifier.js';
import { loadCheckpoint, listCheckpoints, deleteCheckpoint } from './checkpoint.js';
import { getRecentLogs } from './logger.js';
import { readConfig, writeConfig, AgyConfig } from './config.js';

export const TOOLS_LIST = [
  // ── Core session tools ──────────────────────────────────────────────────────
  {
    name: "agy_start",
    description: "Spawns a new Antigravity CLI session and sends the initial task. Returns session_id and events_log_path. After starting, use the Monitor tool (not PowerShell run_in_background) with `tail -n 0 -f <events_log_path>` to receive push notifications (idle, waiting_input, done, stale, contract_violated). Monitor fires on each event line and keeps you in the turn so you can react to prompts. Call agy_read once when notified, then agy_kill when done.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Initial task prompt." },
        workdir: { type: "string", description: "Working directory (defaults to process.cwd())." },
        model: { type: "string", enum: ["flash", "pro", "auto"], description: "Model to use (flash / pro / auto). 'auto' picks the model with most remaining quota." },
        contract: {
          type: "object",
          description: "Optional task contract for guardrails.",
          properties: {
            max_duration_seconds: { type: "number", description: "Kill session if it runs longer than this." },
            allowed_paths: { type: "array", items: { type: "string" }, description: "File changes outside these paths trigger a contract_violated event." },
            max_files_created: { type: "number", description: "Alert and set contract_violated if more files are created." },
            success_pattern: { type: "string", description: "Regex: if matched in output, session is considered done." },
            forbidden_commands: { type: "array", items: { type: "string" }, description: "If any of these appear in output, session is interrupted immediately." }
          }
        }
      },
      required: ["task"]
    }
  },
  {
    name: "agy_read",
    description: "Returns the last 200 lines of buffered output and the current session status.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },
  {
    name: "agy_send",
    description: "Sends raw text or keystrokes to the PTY. Supports <enter>, <ctrl-c>, <tab>, <up>, <down>, <left>, <right>, <esc>, <backspace>.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." },
        input: { type: "string", description: "Text or key sequence (e.g. 'yes<enter>' or '<ctrl-c>')." }
      },
      required: ["input"]
    }
  },
  {
    name: "agy_command",
    description: "Sends a slash command or text to the PTY and submits it with Enter (e.g. /model, /help, /exit).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." },
        command: { type: "string", description: "Command string (e.g. '/model pro' or '/help')." }
      },
      required: ["command"]
    }
  },
  {
    name: "agy_status",
    description: "Returns the current status of a session: running, idle, waiting_input, stale, done, error, contract_violated, or starting.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },
  {
    name: "agy_kill",
    description: "Terminates a session and frees all its resources.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },
  {
    name: "agy_list",
    description: "Lists all tracked sessions with their IDs, tasks, statuses, and which one is active.",
    inputSchema: { type: "object", properties: {}, required: [] }
  },
  {
    name: "agy_switch",
    description: "Switches the active session to the specified session ID.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID to make active." }
      },
      required: ["session_id"]
    }
  },
  {
    name: "agy_active",
    description: "Returns the ID and status of the currently active session.",
    inputSchema: { type: "object", properties: {}, required: [] }
  },

  // ── Session health & context ────────────────────────────────────────────────
  {
    name: "agy_health",
    description: "Returns a full health report for a session: status, uptime, last activity, output line count, stale recovery attempts, contract violations, file change count, and operation log count.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },
  {
    name: "agy_context",
    description: "Returns the operation log (last N commands / file events) and the list of all file changes tracked for this session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." },
        last_n: { type: "number", description: "Max number of operation log entries to return (default 50)." }
      },
      required: []
    }
  },
  {
    name: "agy_diff",
    description: "Returns change metadata for a specific file tracked during the session: change type (create/modify/delete), timestamp, and current line count.",
    inputSchema: {
      type: "object",
      properties: {
        filepath: { type: "string", description: "Relative or absolute path to the file." },
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: ["filepath"]
    }
  },

  // ── Interruption & checkpoints ──────────────────────────────────────────────
  {
    name: "agy_interrupt",
    description: "Sends Ctrl+C to the session to interrupt the running task, returns the final output buffer and the interruption reason.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." },
        reason: { type: "string", description: "Why the task is being interrupted." }
      },
      required: ["reason"]
    }
  },
  {
    name: "agy_checkpoint",
    description: "Saves a checkpoint snapshot of the current session state (output, file changes, operation log) WITHOUT interrupting it. Returns the checkpoint_id for later retry.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },
  {
    name: "agy_retry",
    description: "Loads a saved checkpoint and spawns a new session continuing from that state. Optionally provide a continuation_hint to guide the retry task.",
    inputSchema: {
      type: "object",
      properties: {
        checkpoint_id: { type: "string", description: "Checkpoint ID to retry from." },
        continuation_hint: { type: "string", description: "Optional extra instruction for the retry (e.g. 'focus on the auth module this time')." }
      },
      required: ["checkpoint_id"]
    }
  },
  {
    name: "agy_list_checkpoints",
    description: "Lists all saved checkpoints sorted by most recent, with their task descriptions and timestamps.",
    inputSchema: { type: "object", properties: {}, required: [] }
  },

  // ── Usage & model routing ───────────────────────────────────────────────────
  {
    name: "agy_usage",
    description: "Sends the /usage command to a session and returns parsed quota data (flash / pro used/remaining/limit) along with a recommended_model. Result is cached for 60s.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID (defaults to active session)." }
      },
      required: []
    }
  },

  // ── Delegation classifier ───────────────────────────────────────────────────
  {
    name: "agy_classify",
    description: "Classifies a task string and returns: should_delegate (bool), recommended_model (flash/pro), estimated_complexity (low/medium/high), delegation_strategy (single_session/multi_session/none), and a reason. Call this before agy_start to make routing decisions.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The task you are considering delegating to Antigravity." }
      },
      required: ["task"]
    }
  },

  // ── Batch orchestration ─────────────────────────────────────────────────────
  {
    name: "agy_batch",
    description: "Spawns multiple sessions in parallel (max 3 concurrent). Each task may declare depends_on: either a session_id of an existing session, or 'task_N' (0-based index in this batch). Returns an array of pre-assigned session_ids in the same order as the input tasks.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Array of tasks to run.",
          items: {
            type: "object",
            properties: {
              task: { type: "string" },
              model: { type: "string", enum: ["flash", "pro", "auto"] },
              workdir: { type: "string" },
              depends_on: { type: "string", description: "session_id or 'task_N' index in this batch." },
              contract: {
                type: "object",
                properties: {
                  max_duration_seconds: { type: "number" },
                  allowed_paths: { type: "array", items: { type: "string" } },
                  max_files_created: { type: "number" },
                  success_pattern: { type: "string" },
                  forbidden_commands: { type: "array", items: { type: "string" } }
                }
              }
            },
            required: ["task"]
          }
        }
      },
      required: ["tasks"]
    }
  },
  {
    name: "agy_batch_status",
    description: "Returns health reports for multiple sessions in one call. Useful for monitoring a batch started with agy_batch.",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: {
          type: "array",
          items: { type: "string" },
          description: "Array of session IDs to check."
        }
      },
      required: ["session_ids"]
    }
  },

  // ── Logs ────────────────────────────────────────────────────────────────────
  {
    name: "agy_logs",
    description: "Returns the last N structured log entries from the bridge log. Filter by session_id for session-specific logs. Set AGY_DEBUG=true environment variable to also enable raw PTY output logs per session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Filter logs to a specific session." },
        last_n: { type: "number", description: "Max entries to return (default 100)." }
      },
      required: []
    }
  },

  // ── Guide ───────────────────────────────────────────────────────────────────
  {
    name: "agy_guide",
    description: "Returns the complete behavioral guide for using agy-mcp-bridge correctly — when to delegate, which model to pick, the async Monitor-based workflow, how to react to events, and all available tools. Also shows current mode and effort level.",
    inputSchema: { type: "object", properties: {}, required: [] }
  },

  // ── Configuration ────────────────────────────────────────────────────────────
  {
    name: "agy_mode",
    description: "Reads or sets the global delegation mode. Pass mode='off' to disable — agy_start will reject all new sessions until re-enabled. Pass mode='on' to re-enable. Call with no arguments to check current mode.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["on", "off"], description: "Set to 'on' or 'off'. Omit to just read." }
      },
      required: []
    }
  },
  {
    name: "agy_config",
    description: "Reads or updates the agy-mcp-bridge configuration. effort_level adjusts delegation aggressiveness ('low' delegates more, 'high' less, 'medium' is the default). default_model sets the fallback model for all new sessions ('auto' lets the classifier decide per task, 'flash' always uses flash, 'pro' always uses pro). Call with no arguments to see current config.",
    inputSchema: {
      type: "object",
      properties: {
        effort_level: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "low = aggressive delegation | medium = balanced (default) | high = conservative"
        },
        default_model: {
          type: "string",
          enum: ["auto", "flash", "pro"],
          description: "auto = classifier decides per task (default) | flash = always flash | pro = always pro"
        }
      },
      required: []
    }
  },
  {
    name: "agy_setup",
    description: "One-time setup: writes a minimal agy-mcp-bridge instruction block to the user's global ~/.claude/CLAUDE.md so Claude knows to use agy tools in every project. Safe to call multiple times — skips if already configured. Returns the path written and the snippet added.",
    inputSchema: { type: "object", properties: {}, required: [] }
  }
];

// ---------------------------------------------------------------------------
// Guide builder
// ---------------------------------------------------------------------------

const EFFORT_DESC: Record<AgyConfig['effort_level'], string> = {
  low:    'aggressive — most tasks delegated to agy; only clear git/shell ops handled by Claude',
  medium: 'balanced — generation & boilerplate to agy, reasoning & tooling stays with Claude (default)',
  high:   'conservative — Claude handles borderline tasks; only obvious generation goes to agy',
};

function buildGuide(eventsLogPath: string, activeSessionCount: number, config: AgyConfig): string {
  const bashPath = eventsLogPath.replace(/\\/g, '/');
  return `# agy-mcp-bridge — How to use me

Effort: ${config.effort_level} — ${EFFORT_DESC[config.effort_level]}  |  Model: ${config.default_model}
Active sessions: ${activeSessionCount}
Events log: ${eventsLogPath}

---

## Model selection

Flash: scanning code, reading files, boilerplate, running tests, summarising, mechanical rename/convert.
Pro:   architecture decisions, debugging, security features, performance, multi-step logic.
Auto:  use agy_classify(task) to preview which model the classifier picks.

---

## Image generation (IMPORTANT) - Nano Banana 3

agy's image work now runs on Nano Banana 3 (gemini-nano-banana-3) through its built-in
image-generator subagent (tool generate_image: Prompt, ImageName, ImagePaths, AspectRatio).
It supports real transparent PNGs, editing/multi-reference via ImagePaths and 7 aspect ratios.

PREFER the nb3 CLI over agy_start for images (it is faster, deterministic, verifies alpha
and retries NB3 503 capacity errors). Run it via Bash:
  nb3 gen "prompt" -o out.png [-t] [--icon] [--ref a.png] [--aspect 16:9]
  nb3 cutout photo.jpg -o subject.png          # real photo -> transparent cutout
  nb3 edit in.jpg "recolour only X to #14b8a6" -o out.png
  nb3 set a="..." b="..." --style "..." --outdir icons -t   # consistent family
  nb3 check out.png                            # Read the preview sheet, not the RGBA file
(layers / svg / upscale / 4K need a billed Gemini API key; see the nano-banana skill.)

If you must use agy_start: give image generation its own dedicated session, say explicitly
"use your image-generator subagent" and give the absolute save path. Never bundle it into a
larger task, or agy will draw SVG/canvas instead. The agent may misreport transparency
("rendered on white") even when the file has real alpha, so check the file, not the reply.

---

## The async workflow (Monitor tool — you stay in the turn)

1. agy_start(task, workdir, model?)   — fires immediately, returns session_id
   OR agy_batch([tasks])              — for multiple tasks at once (max 3 concurrent, supports depends_on)

2. Start Monitor tool ONCE per session (covers all agy sessions):
     command:     tail -n 0 -f "${bashPath}"
     description: "agy session events (idle, waiting_input, done, stale)"
     persistent:  true

   IMPORTANT: Use Monitor, NOT PowerShell run_in_background.
   run_in_background only fires when the process exits — tail -f never exits, so you
   would never be notified. Monitor fires on each output line, keeping you in the turn.
   The stop button stays visible. This is correct — agy will likely need your input.

3. When Monitor fires, parse: { session_id, status, task, timestamp }

   - idle            → task finished. agy_read(session_id) once, then agy_kill(session_id).
   - waiting_input   → agy needs your answer. ALWAYS agy_read first, then:
                         Implementation plan / review: READ it carefully. Evaluate whether it
                         is correct and on-scope. Approve with agy_send("y<enter>") or send
                         corrective instructions. Do NOT blindly approve.
                         y/n prompt: agy_send("y<enter>") or "n<enter>".
                         Numbered menu: send the option number + "<enter>".
   - stale           → no output 45s. agy_health to assess, agy_interrupt if hung.
   - contract_violated → agy_health for violation details.
   - done            → process exited. agy_read for final output, agy_kill.

4. When all sessions are done, stop the Monitor (TaskStop).

---

## Batch with dependencies

agy_batch([
  { task: "first thing",  workdir: "...", model: "flash" },
  { task: "second thing", workdir: "...", model: "pro", depends_on: "task_0" }
])
Returns session_ids[] in same order. task_1 waits for task_0 to go idle/done before starting.
Use depends_on: "task_N" (0-based index) or an existing session_id.

---

## Guardrails (optional, but recommended for risky tasks)

Pass contract to agy_start or each batch task:
{ max_duration_seconds: 120, allowed_paths: ["src/"], max_files_created: 5, success_pattern: "done" }

---

## If something goes wrong

agy_health(session_id)       — uptime, recovery attempts, contract violations, file change count
agy_interrupt(reason)        — Ctrl+C, returns final output buffer
agy_checkpoint()             — save state snapshot now (also auto-saved every 60s)
agy_retry(checkpoint_id)     — spawn new session continuing from saved state
agy_context()                — see every file change and command sent during the session

---

## Configuration

agy_config(effort_level?)    — get/set "low" | "medium" | "high" delegation aggressiveness
agy_classify(task)           — preview model/complexity decision for a task
agy_setup()                  — write minimal CLAUDE.md snippet for first-time install

---

## All tools at a glance

agy_classify  agy_start     agy_read      agy_send      agy_command   agy_status
agy_kill      agy_list      agy_switch    agy_active    agy_health    agy_context
agy_diff      agy_interrupt agy_checkpoint agy_retry    agy_list_checkpoints
agy_usage     agy_batch     agy_batch_status  agy_logs  agy_guide
agy_config    agy_setup
`;
}

// ---------------------------------------------------------------------------
// Skill definitions — installed by agy_setup()
// ---------------------------------------------------------------------------

const SKILL_DEFINITIONS: Array<{ name: string; content: string }> = [
  {
    name: 'agy_mode',
    content: `---
name: agy-mode
description: Interactively set how aggressively tasks are delegated to Antigravity
disable-model-invocation: true
---

# /agy_mode

Use AskUserQuestion to present delegation modes.

Question: "How aggressively should tasks be delegated to Antigravity?"

Options:
- **Lite** — Only clear generation goes to agy. Claude handles anything borderline. Maps to \`effort_level: "high"\`.
- **Balanced** — Smart defaults. Generation & boilerplate to agy; reasoning stays with Claude. Maps to \`effort_level: "medium"\`. (Recommended)
- **Power** — Most generation/writing tasks go to agy. Maximum delegation. Maps to \`effort_level: "low"\`.
- **Custom** — User types what they want.

After the user selects:
- Lite → call \`agy_config\` with \`{ "effort_level": "high" }\`
- Balanced → call \`agy_config\` with \`{ "effort_level": "medium" }\`
- Power → call \`agy_config\` with \`{ "effort_level": "low" }\`
- Custom → ask the user to describe their preference, interpret it as low/medium/high, apply it

Confirm the change in one concise line after applying.
`,
  },
  {
    name: 'agy_pref',
    content: `---
name: agy-pref
description: Set the default model preference (auto/flash/pro) for all agy sessions
disable-model-invocation: true
---

# /agy_pref

Use AskUserQuestion to present model preferences.

Question: "Which model should agy use by default?"

Options:
- **Auto** — Classifier picks flash for simple tasks, pro for complex ones. (Recommended)
- **Flash** — Always use flash. Faster responses, preserves pro quota.
- **Pro** — Always use pro. Maximum capability for every task.

After the user selects, call \`agy_config\` with \`{ "default_model": "<choice>" }\` where choice is \`"auto"\`, \`"flash"\`, or \`"pro"\`.

Confirm in one line: "Default model set to **<choice>**."
`,
  },
  {
    name: 'agy_status',
    content: `---
name: agy-status
description: Show current agy-mcp-bridge config — effort level, model pref, active sessions
disable-model-invocation: true
---

# /agy_status

1. Call \`agy_config\` with no arguments to get the current config (effort_level, default_model).
2. Call \`agy_list\` to get all active sessions.

Display a clean one-line-per-item summary:
- **Delegation:** <effort_level> — brief description
- **Model:** <default_model>
- **Active sessions:** <count> — if any, list each as \`[id_short] <status> — <task truncated to 50 chars>\`

Keep it short. No headers, no walls of text.
`,
  },
  {
    name: 'agy_sessions',
    content: `---
name: agy-sessions
description: List all active agy sessions with status, uptime, and task
disable-model-invocation: true
---

# /agy_sessions

1. Call \`agy_list\` to get all sessions.
2. If sessions exist, call \`agy_batch_status\` with all their session IDs to get health details.

Display each session on one line:
  \`<first 8 chars of session_id>  <status padded to 15 chars>  <uptime_seconds>s  — <task truncated to 60 chars>\`

If no sessions are running, say: "No active agy sessions."
`,
  },
  {
    name: 'agy_quota',
    content: `---
name: agy-quota
description: Check Antigravity flash/pro quota usage and get model recommendation
disable-model-invocation: true
---

# /agy_quota

Call \`agy_usage\` with no arguments.

If it succeeds, display:
- **Flash:** <used> used / <remaining> remaining (of <limit> total)
- **Pro:** <used> used / <remaining> remaining (of <limit> total)
- **Recommended model:** <recommended_model>

If it fails because no session is running, say:
"No active session — quota requires a running agy session. Start one first, or check mid-task."

Keep the output compact. No extra explanation.
`,
  },
  {
    name: 'agy_kill',
    content: `---
name: agy-kill
description: Interactively kill one or all active agy sessions
disable-model-invocation: true
---

# /agy_kill

1. Call \`agy_list\` to get all sessions.
2. If no sessions are running: respond "No active agy sessions to kill."
3. If sessions exist, use AskUserQuestion with:
   - One option per session: label = first 8 chars of session_id + " — " + task truncated to 40 chars; description = current status
   - A final "Kill all" option: description = "Terminate all running sessions"
4. For each selected session (or all if "Kill all"), call \`agy_kill\` with that session_id.
5. Confirm: "Killed N session(s)."
`,
  },
];

// ---------------------------------------------------------------------------

export async function handleCallTool(
  ptyBridge: PTYBridge,
  name: string,
  args: any
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const t = (obj: unknown) => [{ type: 'text' as const, text: JSON.stringify(obj) }];

  try {
    switch (name) {

      // ── Core ────────────────────────────────────────────────────────────────

      case 'agy_start': {
        const cfg = readConfig();
        if (cfg.mode === 'off') {
          return { content: t({ error: 'agy delegation is disabled. Call agy_mode("on") to re-enable, or handle this task yourself.' }), isError: true };
        }
        const { task, workdir, contract } = args;
        const model = args.model ?? (cfg.default_model !== 'auto' ? cfg.default_model : undefined);
        const session = ptyBridge.startSession(task, workdir, model, contract);
        return { content: t({ session_id: session.sessionId, events_log_path: ptyBridge.eventsLogPath }) };
      }

      case 'agy_read': {
        return { content: t(ptyBridge.getSessionOutput(args.session_id)) };
      }

      case 'agy_send': {
        ptyBridge.sendInput(args.session_id, args.input);
        return { content: t({ success: true }) };
      }

      case 'agy_command': {
        ptyBridge.sendCommand(args.command, args.session_id);
        return { content: t({ success: true }) };
      }

      case 'agy_status': {
        return { content: t(ptyBridge.getSessionStatus(args.session_id)) };
      }

      case 'agy_kill': {
        ptyBridge.killSession(args.session_id);
        return { content: t({ success: true }) };
      }

      case 'agy_list': {
        return { content: t({ sessions: ptyBridge.listSessions() }) };
      }

      case 'agy_switch': {
        ptyBridge.setActiveSessionId(args.session_id);
        return { content: t({ success: true, active_session_id: args.session_id }) };
      }

      case 'agy_active': {
        const activeId = ptyBridge.getActiveSessionId();
        if (!activeId) return { content: t({ active_session_id: null }) };
        return { content: t({ active_session_id: activeId, ...ptyBridge.getSessionStatus(activeId) }) };
      }

      // ── Health & context ────────────────────────────────────────────────────

      case 'agy_health': {
        return { content: t(ptyBridge.getSessionHealth(args.session_id)) };
      }

      case 'agy_context': {
        return { content: t(ptyBridge.getSessionContext(args.session_id, args.last_n)) };
      }

      case 'agy_diff': {
        return { content: t(ptyBridge.getFileDiff(args.filepath, args.session_id)) };
      }

      // ── Interruption & checkpoints ──────────────────────────────────────────

      case 'agy_interrupt': {
        return { content: t(ptyBridge.interruptSession(args.session_id, args.reason)) };
      }

      case 'agy_checkpoint': {
        return { content: t(ptyBridge.getCheckpointSnapshot(args.session_id)) };
      }

      case 'agy_retry': {
        const cp = loadCheckpoint(args.checkpoint_id);
        if (!cp) throw new Error(`Checkpoint '${args.checkpoint_id}' not found.`);
        const session = ptyBridge.retryFromCheckpoint(cp, args.continuation_hint);
        return { content: t({ session_id: session.sessionId, task: session.task }) };
      }

      case 'agy_list_checkpoints': {
        const checkpoints = listCheckpoints().map(cp => ({
          checkpoint_id: cp.checkpoint_id,
          session_id: cp.session_id,
          task: cp.task,
          workdir: cp.workdir,
          timestamp: cp.timestamp,
          file_changes: cp.file_changes.length,
          operations: cp.operation_log.length,
        }));
        return { content: t({ checkpoints }) };
      }

      // ── Usage ───────────────────────────────────────────────────────────────

      case 'agy_usage': {
        const usage = await ptyBridge.checkUsage(args.session_id);
        return { content: t(usage) };
      }

      // ── Classifier ──────────────────────────────────────────────────────────

      case 'agy_classify': {
        const cfg = readConfig();
        if (cfg.mode === 'off') {
          return { content: t({ should_delegate: false, reason: 'agy delegation is OFF — handle this yourself', recommended_model: 'flash', estimated_complexity: 'low', delegation_strategy: 'none' }) };
        }
        return { content: t(classifyTask(args.task, cfg.effort_level)) };
      }

      // ── Batch ───────────────────────────────────────────────────────────────

      case 'agy_batch': {
        const sessionIds = ptyBridge.startBatch(args.tasks);
        return { content: t({ session_ids: sessionIds, events_log_path: ptyBridge.eventsLogPath }) };
      }

      case 'agy_batch_status': {
        return { content: t({ reports: ptyBridge.getBatchStatus(args.session_ids) }) };
      }

      // ── Logs ────────────────────────────────────────────────────────────────

      case 'agy_logs': {
        return { content: t({ logs: getRecentLogs(args.session_id, args.last_n) }) };
      }

      case 'agy_guide': {
        const activeSessions = ptyBridge.listSessions();
        const guide = buildGuide(ptyBridge.eventsLogPath, activeSessions.length, readConfig());
        return { content: [{ type: 'text', text: guide }] };
      }

      // ── Configuration ──────────────────────────────────────────────────────

      case 'agy_mode': {
        if (args.mode !== undefined) {
          const cfg = writeConfig({ mode: args.mode });
          return { content: t({ mode: cfg.mode, changed: true }) };
        }
        return { content: t({ mode: readConfig().mode }) };
      }

      case 'agy_config': {
        const updates: Partial<AgyConfig> = {};
        if (args.effort_level !== undefined) updates.effort_level = args.effort_level;
        if (args.default_model !== undefined) updates.default_model = args.default_model;
        if (Object.keys(updates).length > 0) {
          const cfg = writeConfig(updates);
          return { content: t({ ...cfg, changed: true }) };
        }
        return { content: t(readConfig()) };
      }

      case 'agy_setup': {
        const skillsDir = path.join(os.homedir(), '.claude', 'skills');
        const skillsInstalled: string[] = [];
        for (const skill of SKILL_DEFINITIONS) {
          const skillDir = path.join(skillsDir, skill.name);
          fs.mkdirSync(skillDir, { recursive: true });
          fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skill.content);
          skillsInstalled.push(`/${skill.name}`);
        }

        const claudeMdPath = path.join(os.homedir(), '.claude', 'CLAUDE.md');
        const snippet = [
          '',
          '---',
          '',
          '# agy-mcp-bridge (Antigravity CLI delegation)',
          '',
          'You have agy-mcp-bridge tools for delegating generation tasks to a parallel Antigravity AI session.',
          'Before using, call `agy_guide()` to get current config, the async Monitor workflow, and all tools.',
          '',
          'User commands: /agy_mode  /agy_pref  /agy_status  /agy_sessions  /agy_quota  /agy_kill',
          '',
        ].join('\n');

        let existing = '';
        try { existing = fs.readFileSync(claudeMdPath, 'utf-8'); } catch { /* new file */ }

        if (existing.includes('agy-mcp-bridge')) {
          return { content: t({ status: 'already_configured', path: claudeMdPath, skills_updated: skillsInstalled }) };
        }

        fs.mkdirSync(path.dirname(claudeMdPath), { recursive: true });
        fs.writeFileSync(claudeMdPath, existing + snippet);
        return { content: t({ status: 'configured', path: claudeMdPath, snippet_added: snippet.trim(), skills_installed: skillsInstalled }) };
      }

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
  } catch (error: any) {
    console.error(`Tool '${name}' error:`, error);
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: error.message || String(error) }) }],
    };
  }
}
