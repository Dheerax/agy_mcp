import * as pty from 'node-pty';
import { v4 as uuidv4 } from 'uuid';
import stripAnsi from 'strip-ansi';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  SessionStatus,
  TaskContract,
  ContractViolation,
  OperationLogEntry,
  FileChangeEntry,
  UsageData,
  BatchTask,
  HealthReport,
} from './types.js';
import { log, writeRawLog } from './logger.js';
import { saveCheckpoint } from './checkpoint.js';

export type { SessionStatus };

export interface SessionObject {
  sessionId: string;
  task: string;
  model?: string;
  ptyProcess: pty.IPty;
  outputLines: string[];
  rawBuffer: string;
  status: SessionStatus;
  exitCode?: number;
  createdAt: number;
  lastActivity: number;
  lastDataTime: number;
  isExited: boolean;
  lastEmittedStatus: SessionStatus | null;
  idleTimer: NodeJS.Timeout | null;
  staleTimer: NodeJS.Timeout | null;
  recoveryCheckTimer: NodeJS.Timeout | null;
  recoveryAttempts: number;
  taskSent: boolean;
  trustAccepted: boolean;
  fileWatcherActive: boolean;
  startingTimeoutTimer: NodeJS.Timeout | null;
  workdir: string;

  // Context bucket
  operationLog: OperationLogEntry[];
  fileChanges: Map<string, FileChangeEntry>;
  fileWatcher: fs.FSWatcher | null;

  // Contract enforcement
  contract: TaskContract | null;
  contractViolations: ContractViolation[];
  contractMonitor: NodeJS.Timeout | null;

  // Checkpoint auto-save
  checkpointTimer: NodeJS.Timeout | null;
  lastCheckpointId: string | null;

  // Usage cache
  usageCache: { data: UsageData; expiresAt: number } | null;
}

const MAX_OPERATION_LOG = 50;
const IDLE_THRESHOLD_MS = 5000;
const IDLE_TIMER_MS = 5500;
const STALE_THRESHOLD_MS = 45000;
const STALE_TIMER_MS = 50000;
const RECOVERY_WINDOW_MS = 5000;
const CONTRACT_CHECK_INTERVAL_MS = 10000;
const CHECKPOINT_INTERVAL_MS = 60000;
const MAX_CONCURRENT_SESSIONS = 3;

export class PTYBridge {
  private sessions = new Map<string, SessionObject>();
  private activeSessionId: string | null = null;
  private cleanupInterval: NodeJS.Timeout;
  public readonly eventsLogPath: string = path.join(os.homedir(), '.agy-mcp-events.jsonl');

  // Batch orchestration
  private batchQueue: Array<{ task: BatchTask; sessionId: string }> = [];
  private pendingDependencies = new Map<string, { task: BatchTask; sessionId: string }>();

  constructor() {
    this.cleanupInterval = setInterval(() => this.cleanupIdleSessions(), 60000);
  }

  // ---------------------------------------------------------------------------
  // Internal event emission
  // ---------------------------------------------------------------------------

  private emitEvent(session: SessionObject, status: SessionStatus): void {
    if (status === session.lastEmittedStatus) return;
    session.lastEmittedStatus = status;

    const event = JSON.stringify({
      session_id: session.sessionId,
      task: session.task,
      status,
      timestamp: Date.now(),
    });
    try {
      fs.appendFileSync(this.eventsLogPath, event + '\n');
    } catch { /* ignore */ }

    log('session_status_change', {
      session_id: session.sessionId,
      output_summary: status,
    });

    // Trigger batch queue processing when a session becomes available
    if (status === 'idle' || status === 'done') {
      this.onSessionAvailable(session.sessionId);
    }
  }

  // ---------------------------------------------------------------------------
  // Batch orchestration helpers
  // ---------------------------------------------------------------------------

  private getActiveConcurrentCount(): number {
    return Array.from(this.sessions.values()).filter(s => !s.isExited).length;
  }

  private onSessionAvailable(completedSessionId: string): void {
    // Start tasks that were waiting on this specific dependency
    for (const [, entry] of this.pendingDependencies) {
      if (entry.task.depends_on === completedSessionId) {
        this.pendingDependencies.delete(entry.sessionId);
        if (this.getActiveConcurrentCount() < MAX_CONCURRENT_SESSIONS) {
          try {
            this.startSessionInternal(entry.task, entry.sessionId);
          } catch (err) {
            log('dep_task_start_failed', { session_id: entry.sessionId, error: String(err), level: 'error' });
          }
        } else {
          this.batchQueue.push(entry);
        }
      }
    }
    // Fill capacity from generic queue
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.getActiveConcurrentCount() < MAX_CONCURRENT_SESSIONS && this.batchQueue.length > 0) {
      const next = this.batchQueue.shift()!;
      try {
        this.startSessionInternal(next.task, next.sessionId);
      } catch (err) {
        log('queue_task_start_failed', { session_id: next.sessionId, error: String(err), level: 'error' });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Executable resolution
  // ---------------------------------------------------------------------------

  private findExecutableInPath(name: string): string | null {
    const pathEnv = process.env.PATH || '';
    const dirs = pathEnv.split(path.delimiter);
    const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1'] : [''];

    for (const dir of dirs) {
      for (const ext of extensions) {
        const full = path.join(dir, `${name}${ext}`);
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
        } catch { /* skip inaccessible */ }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Session ID helpers
  // ---------------------------------------------------------------------------

  private resolveSessionId(sessionId?: string): string {
    const id = sessionId || this.activeSessionId;
    if (!id) throw new Error('No session ID provided and no active session.');
    return id;
  }

  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  public setActiveSessionId(sessionId: string): void {
    if (!this.sessions.has(sessionId)) throw new Error(`Session '${sessionId}' not found.`);
    this.activeSessionId = sessionId;
  }

  // ---------------------------------------------------------------------------
  // Core session start
  // ---------------------------------------------------------------------------

  public startSession(task: string, workdir?: string, model?: string, contract?: TaskContract): SessionObject {
    const sessionId = uuidv4();
    return this.startSessionInternal({ task, workdir, model, contract }, sessionId);
  }

  private startSessionInternal(batchTask: BatchTask, sessionId: string): SessionObject {
    const { task, workdir, model, contract } = batchTask;

    let exePath = this.findExecutableInPath('agy');
    let args: string[] = [];

    if (!exePath) exePath = this.findExecutableInPath('antigravity');
    if (!exePath) {
      exePath = this.findExecutableInPath('antigravity-ide');
      if (exePath) args = ['chat'];
    }
    if (!exePath) {
      throw new Error(
        "Could not find 'agy', 'antigravity', or 'antigravity-ide' in PATH. " +
        "Ensure the Antigravity CLI is installed."
      );
    }

    const spawnCwd = workdir || process.cwd();

    const ptyProcess = pty.spawn(exePath, args, {
      name: 'xterm-256color',
      cols: 220,
      rows: 50,
      cwd: spawnCwd,
      env: process.env,
    });

    const now = Date.now();
    const session: SessionObject = {
      sessionId,
      task,
      model,
      ptyProcess,
      outputLines: [],
      rawBuffer: '',
      status: 'starting',
      createdAt: now,
      lastActivity: now,
      lastDataTime: now,
      isExited: false,
      lastEmittedStatus: null,
      idleTimer: null,
      staleTimer: null,
      recoveryCheckTimer: null,
      recoveryAttempts: 0,
      taskSent: false,
      trustAccepted: false,
      fileWatcherActive: false,
      startingTimeoutTimer: null,
      workdir: spawnCwd,
      operationLog: [],
      fileChanges: new Map(),
      fileWatcher: null,
      contract: contract ?? null,
      contractViolations: [],
      contractMonitor: null,
      checkpointTimer: null,
      lastCheckpointId: null,
      usageCache: null,
    };

    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;

    this.setupFileWatcher(session);
    if (contract) this.startContractMonitor(session);
    this.startCheckpointTimer(session);
    this.startStartingTimeout(session);

    log('session_start', { session_id: sessionId, input_summary: task });

    // ---- PTY data handler ----
    ptyProcess.onData((data) => {
      const now2 = Date.now();
      session.lastActivity = now2;
      session.lastDataTime = now2;

      writeRawLog(sessionId, data);

      const clean = stripAnsi(data);
      session.rawBuffer += clean;

      // Extract completed lines
      const lines = session.rawBuffer.split(/\r?\n/);
      if (lines.length > 1) {
        const completed = lines.slice(0, -1);
        session.rawBuffer = lines[lines.length - 1];
        session.outputLines.push(...completed);
        if (session.outputLines.length > 200) {
          session.outputLines = session.outputLines.slice(-200);
        }
      }

      // Reset stale status if it was stale and we got fresh data
      if (session.status === 'stale') {
        session.status = 'running';
      }

      // Auto-accept the folder trust dialog that agy shows for new workdirs.
      // The dialog appears before the main header and blocks startup entirely.
      if (!session.taskSent && !session.trustAccepted) {
        const recentOutput = session.outputLines.slice(-8).join('\n') + '\n' + session.rawBuffer;
        if (
          /Navigate.*enter.*Confirm|↑.*↓.*Navigate|↑\/↓/i.test(recentOutput) &&
          /trust|permission to read/i.test(recentOutput)
        ) {
          session.trustAccepted = true;
          setTimeout(() => {
            if (!session.isExited) session.ptyProcess.write('\r'); // select default: "Yes, I trust"
          }, 300);
        }
      }

      // Deferred task injection after sign-in header
      if (!session.taskSent) {
        const fullOutput = session.outputLines.join('\n') + '\n' + session.rawBuffer;
        if (/Antigravity CLI \d+\.\d+\.\d+/.test(fullOutput)) {
          session.status = 'running';
          session.taskSent = true;
          session.fileWatcherActive = true; // only track file changes once task is live

          // Clear the starting timeout — session is healthy
          if (session.startingTimeoutTimer) {
            clearTimeout(session.startingTimeoutTimer);
            session.startingTimeoutTimer = null;
          }

          setTimeout(() => {
            if (!session.isExited) {
              session.ptyProcess.write(task + '\r');
              this.addOperation(session, 'command', task, `sent task: ${task.slice(0, 80)}`);
            }
          }, 300);
        }
      }

      // Check success_pattern contract
      if (session.contract?.success_pattern && !session.isExited) {
        const fullOut = session.outputLines.join('\n') + '\n' + session.rawBuffer;
        if (new RegExp(session.contract.success_pattern).test(fullOut)) {
          this.emitEvent(session, 'idle');
        }
      }

      // Check forbidden_commands in output
      if (session.contract?.forbidden_commands?.length) {
        const lastChunk = clean;
        for (const forbidden of session.contract.forbidden_commands) {
          if (lastChunk.includes(forbidden)) {
            this.recordContractViolation(session, 'forbidden_command', `Output contained forbidden command: ${forbidden}`);
            this.interruptSessionInternal(session, `forbidden command detected: ${forbidden}`);
            break;
          }
        }
      }

      // Resume-from-idle detection
      if (session.lastEmittedStatus === 'idle' || session.lastEmittedStatus === 'waiting_input') {
        this.emitEvent(session, 'running');
      }

      // Reset idle timer
      if (session.idleTimer) clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(() => {
        session.idleTimer = null;
        if (!session.isExited) {
          this.emitEvent(session, this.evaluateStatus(session));
        }
      }, IDLE_TIMER_MS);

      // Reset stale timer
      if (session.staleTimer) clearTimeout(session.staleTimer);
      if (session.recoveryCheckTimer) {
        clearTimeout(session.recoveryCheckTimer);
        session.recoveryCheckTimer = null;
      }
      session.staleTimer = setTimeout(() => {
        session.staleTimer = null;
        if (!session.isExited) this.attemptSoftRecovery(session);
      }, STALE_TIMER_MS);
    });

    // ---- PTY exit handler ----
    ptyProcess.onExit(({ exitCode }) => {
      this.clearAllTimers(session);
      session.isExited = true;
      session.exitCode = exitCode;
      session.status = 'done';
      session.lastActivity = Date.now();
      if (session.fileWatcher) {
        try { session.fileWatcher.close(); } catch { /* ignore */ }
        session.fileWatcher = null;
      }
      this.emitEvent(session, 'done');
      log('session_exit', { session_id: sessionId, output_summary: String(exitCode) });
    });

    return session;
  }

  // ---------------------------------------------------------------------------
  // File watcher (context bucket)
  // ---------------------------------------------------------------------------

  private setupFileWatcher(session: SessionObject): void {
    if (!session.workdir) return;
    try {
      const watcher = fs.watch(
        session.workdir,
        { recursive: true, persistent: false },
        (eventType, filename) => {
          if (!filename) return;
          if (!session.fileWatcherActive) return; // ignore changes before task is live
          const target = path.join(session.workdir, filename);
          let type: FileChangeEntry['type'] = 'modify';
          if (eventType === 'rename') {
            type = fs.existsSync(target) ? 'create' : 'delete';
          }
          session.fileChanges.set(target, { type, timestamp: Date.now(), path: target });
          this.addOperation(session, type === 'create' ? 'file_create' : type === 'delete' ? 'file_delete' : 'file_modify', target, `${type}: ${filename}`);

          // Contract: allowed_paths check
          if (session.contract?.allowed_paths?.length) {
            const allowed = session.contract.allowed_paths.some(p =>
              target.startsWith(path.isAbsolute(p) ? p : path.join(session.workdir, p))
            );
            if (!allowed) {
              this.recordContractViolation(session, 'path_violation', `File change outside allowed paths: ${filename}`);
            }
          }

          // Contract: max_files_created
          if (session.contract?.max_files_created != null) {
            const created = Array.from(session.fileChanges.values()).filter(e => e.type === 'create').length;
            if (created > session.contract.max_files_created) {
              this.recordContractViolation(session, 'max_files_exceeded', `${created} files created (limit: ${session.contract.max_files_created})`);
            }
          }
        }
      );
      session.fileWatcher = watcher;
    } catch { /* workdir may not exist or watch may fail — non-fatal */ }
  }

  private addOperation(session: SessionObject, type: OperationLogEntry['type'], target: string | undefined, summary: string): void {
    session.operationLog.push({ timestamp: Date.now(), type, target, summary });
    if (session.operationLog.length > MAX_OPERATION_LOG) {
      session.operationLog = session.operationLog.slice(-MAX_OPERATION_LOG);
    }
  }

  // ---------------------------------------------------------------------------
  // Contract enforcement
  // ---------------------------------------------------------------------------

  private startContractMonitor(session: SessionObject): void {
    session.contractMonitor = setInterval(() => {
      if (session.isExited) {
        clearInterval(session.contractMonitor!);
        session.contractMonitor = null;
        return;
      }
      // max_duration_seconds check
      if (session.contract?.max_duration_seconds != null) {
        const elapsed = (Date.now() - session.createdAt) / 1000;
        if (elapsed > session.contract.max_duration_seconds) {
          this.recordContractViolation(session, 'max_duration', `Exceeded ${session.contract.max_duration_seconds}s limit (elapsed: ${elapsed.toFixed(0)}s)`);
          this.interruptSessionInternal(session, 'max_duration_seconds exceeded');
        }
      }
    }, CONTRACT_CHECK_INTERVAL_MS);
  }

  private recordContractViolation(session: SessionObject, rule: string, detail: string): void {
    // Deduplicate same rule violations
    if (session.contractViolations.some(v => v.rule === rule)) return;
    session.contractViolations.push({ timestamp: Date.now(), rule, detail });
    session.status = 'contract_violated';
    this.emitEvent(session, 'contract_violated');
    log('contract_violation', { session_id: session.sessionId, error: detail });
  }

  private interruptSessionInternal(session: SessionObject, reason: string): void {
    if (!session.isExited) {
      try { session.ptyProcess.write('\x03'); } catch { /* ignore */ }
    }
    log('session_interrupted', { session_id: session.sessionId, input_summary: reason });
  }

  // ---------------------------------------------------------------------------
  // Stale detection + soft recovery
  // ---------------------------------------------------------------------------

  private attemptSoftRecovery(session: SessionObject): void {
    if (session.isExited) return;
    const elapsed = Date.now() - session.lastDataTime;
    if (elapsed < STALE_THRESHOLD_MS) return;

    session.recoveryAttempts++;
    try { session.ptyProcess.write('\r'); } catch { /* ignore */ }

    session.recoveryCheckTimer = setTimeout(() => {
      session.recoveryCheckTimer = null;
      if (!session.isExited && Date.now() - session.lastDataTime >= STALE_THRESHOLD_MS + RECOVERY_WINDOW_MS) {
        session.status = 'stale';
        this.emitEvent(session, 'stale');
        log('session_stale', { session_id: session.sessionId });
      }
    }, RECOVERY_WINDOW_MS);
  }

  // ---------------------------------------------------------------------------
  // Checkpoint auto-save
  // ---------------------------------------------------------------------------

  private startStartingTimeout(session: SessionObject): void {
    // If the task hasn't been injected after 90s, the session is stuck in startup
    // (trust dialog not auto-accepted, model menu open, sign-in required, etc.).
    // Attempt Escape to exit any menu, then Ctrl+C, then mark as error so the
    // events watcher fires and re-invokes Claude instead of hanging forever.
    session.startingTimeoutTimer = setTimeout(() => {
      session.startingTimeoutTimer = null;
      if (session.isExited || session.taskSent) return;
      log('session_start_timeout_escape', { session_id: session.sessionId, level: 'warn' });
      try { session.ptyProcess.write('\x1b'); } catch { /* ignore */ } // Escape

      setTimeout(() => {
        if (session.isExited || session.taskSent) return;
        log('session_start_timeout_error', { session_id: session.sessionId, level: 'error' });
        try { session.ptyProcess.write('\x03'); } catch { /* ignore */ } // Ctrl+C
        session.status = 'error';
        this.emitEvent(session, 'error');
      }, 5000);
    }, 90000);
  }

  private startCheckpointTimer(session: SessionObject): void {
    session.checkpointTimer = setInterval(() => {
      if (session.isExited) {
        clearInterval(session.checkpointTimer!);
        session.checkpointTimer = null;
        return;
      }
      session.lastCheckpointId = saveCheckpoint({
        session_id: session.sessionId,
        task: session.task,
        model: session.model,
        workdir: session.workdir,
        operation_log: [...session.operationLog],
        file_changes: Array.from(session.fileChanges.values()),
        output_tail: session.outputLines.slice(-50),
        timestamp: Date.now(),
      });
    }, CHECKPOINT_INTERVAL_MS);
  }

  private clearAllTimers(session: SessionObject): void {
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
    if (session.staleTimer) { clearTimeout(session.staleTimer); session.staleTimer = null; }
    if (session.recoveryCheckTimer) { clearTimeout(session.recoveryCheckTimer); session.recoveryCheckTimer = null; }
    if (session.contractMonitor) { clearInterval(session.contractMonitor); session.contractMonitor = null; }
    if (session.checkpointTimer) { clearInterval(session.checkpointTimer); session.checkpointTimer = null; }
    if (session.startingTimeoutTimer) { clearTimeout(session.startingTimeoutTimer); session.startingTimeoutTimer = null; }
  }

  // ---------------------------------------------------------------------------
  // Public read/interact API
  // ---------------------------------------------------------------------------

  public getSessionOutput(sessionId?: string): { output: string; status: SessionStatus } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    session.lastActivity = Date.now();
    const status = this.evaluateStatus(session);
    const lines = [...session.outputLines];
    if (session.rawBuffer) lines.push(session.rawBuffer);
    return { output: lines.slice(-200).join('\n'), status };
  }

  public sendInput(sessionId: string | undefined, input: string): void {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);
    if (session.isExited) throw new Error(`Session '${id}' has exited.`);

    session.lastActivity = Date.now();
    this.addOperation(session, 'command', undefined, `input: ${input.slice(0, 80)}`);
    session.ptyProcess.write(this.parseInputKeys(input));
  }

  public sendCommand(command: string, sessionId?: string): void {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);
    if (session.isExited) throw new Error(`Session '${id}' has exited.`);

    session.lastActivity = Date.now();
    this.addOperation(session, 'command', undefined, `command: ${command.slice(0, 80)}`);
    session.ptyProcess.write(command + '\r');
  }

  public getSessionStatus(sessionId?: string): { status: SessionStatus; exitCode?: number } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);
    return { status: this.evaluateStatus(session), exitCode: session.exitCode };
  }

  public killSession(sessionId?: string): void {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    this.clearAllTimers(session);
    if (session.fileWatcher) {
      try { session.fileWatcher.close(); } catch { /* ignore */ }
      session.fileWatcher = null;
    }
    try {
      if (!session.isExited) session.ptyProcess.kill();
    } catch { /* ignore */ }

    this.sessions.delete(id);
    log('session_kill', { session_id: id });

    if (this.activeSessionId === id) {
      this.activeSessionId = null;
      for (const [sid] of this.sessions) { this.activeSessionId = sid; break; }
    }
  }

  public listSessions(): Array<{
    sessionId: string; task: string; status: SessionStatus;
    createdAt: number; isActive: boolean;
  }> {
    return Array.from(this.sessions.values()).map(s => ({
      sessionId: s.sessionId,
      task: s.task,
      status: this.evaluateStatus(s),
      createdAt: s.createdAt,
      isActive: s.sessionId === this.activeSessionId,
    }));
  }

  // ---------------------------------------------------------------------------
  // Health report
  // ---------------------------------------------------------------------------

  public getSessionHealth(sessionId?: string): HealthReport {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    const now = Date.now();
    return {
      session_id: id,
      status: this.evaluateStatus(session),
      uptime_seconds: Math.floor((now - session.createdAt) / 1000),
      last_activity_seconds_ago: Math.floor((now - session.lastActivity) / 1000),
      output_line_count: session.outputLines.length,
      recovery_attempts: session.recoveryAttempts,
      contract_violations: session.contractViolations,
      file_changes_count: session.fileChanges.size,
      operation_log_count: session.operationLog.length,
      is_active: session.sessionId === this.activeSessionId,
      exit_code: session.exitCode,
    };
  }

  // ---------------------------------------------------------------------------
  // Context bucket
  // ---------------------------------------------------------------------------

  public getSessionContext(sessionId?: string, lastN = 50): {
    operation_log: OperationLogEntry[];
    file_changes: FileChangeEntry[];
  } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    return {
      operation_log: session.operationLog.slice(-lastN),
      file_changes: Array.from(session.fileChanges.values()),
    };
  }

  public getFileDiff(filepath: string, sessionId?: string): {
    path: string;
    tracked: boolean;
    change_type?: FileChangeEntry['type'];
    change_timestamp?: number;
    current_line_count?: number;
  } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    const resolved = path.isAbsolute(filepath) ? filepath : path.join(session.workdir, filepath);
    const entry = session.fileChanges.get(resolved);

    let lineCount: number | undefined;
    if (entry?.type !== 'delete') {
      try {
        lineCount = fs.readFileSync(resolved, 'utf-8').split('\n').length;
      } catch { /* file may not exist */ }
    }

    return {
      path: resolved,
      tracked: !!entry,
      change_type: entry?.type,
      change_timestamp: entry?.timestamp,
      current_line_count: lineCount,
    };
  }

  // ---------------------------------------------------------------------------
  // Interrupt / checkpoint
  // ---------------------------------------------------------------------------

  public interruptSession(sessionId: string | undefined, reason: string): {
    success: boolean; output: string; reason: string;
  } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);
    if (session.isExited) throw new Error(`Session '${id}' has already exited.`);

    this.interruptSessionInternal(session, reason);

    const lines = [...session.outputLines];
    if (session.rawBuffer) lines.push(session.rawBuffer);
    return { success: true, output: lines.slice(-100).join('\n'), reason };
  }

  public getCheckpointSnapshot(sessionId?: string): {
    checkpoint_id: string; task: string; workdir: string;
    elapsed_seconds: number; output_lines: number;
    file_changes: number; operations: number;
    contract_status: 'ok' | 'violated' | 'none';
    contract_violations: ContractViolation[];
  } {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);

    const checkpoint_id = saveCheckpoint({
      session_id: id,
      task: session.task,
      model: session.model,
      workdir: session.workdir,
      operation_log: [...session.operationLog],
      file_changes: Array.from(session.fileChanges.values()),
      output_tail: session.outputLines.slice(-50),
      timestamp: Date.now(),
    });
    session.lastCheckpointId = checkpoint_id;

    return {
      checkpoint_id,
      task: session.task,
      workdir: session.workdir,
      elapsed_seconds: Math.floor((Date.now() - session.createdAt) / 1000),
      output_lines: session.outputLines.length,
      file_changes: session.fileChanges.size,
      operations: session.operationLog.length,
      contract_status: session.contract == null ? 'none' : session.contractViolations.length > 0 ? 'violated' : 'ok',
      contract_violations: session.contractViolations,
    };
  }

  // ---------------------------------------------------------------------------
  // Retry from checkpoint
  // ---------------------------------------------------------------------------

  public retryFromCheckpoint(
    checkpoint: import('./types.js').CheckpointData,
    continuationHint?: string
  ): SessionObject {
    const continuationTask = continuationHint
      ? `${continuationHint}\n\nContext from previous attempt:\n${checkpoint.output_tail.join('\n')}`
      : `Continue the following task (previous session was interrupted):\n${checkpoint.task}\n\nLast output:\n${checkpoint.output_tail.join('\n')}`;

    return this.startSession(continuationTask, checkpoint.workdir, checkpoint.model);
  }

  // ---------------------------------------------------------------------------
  // Usage check (best-effort — depends on agy CLI output format)
  // ---------------------------------------------------------------------------

  public async checkUsage(sessionId?: string): Promise<UsageData> {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session '${id}' not found.`);
    if (session.isExited) throw new Error(`Session '${id}' has exited.`);

    // Return cached result if fresh
    if (session.usageCache && Date.now() < session.usageCache.expiresAt) {
      return session.usageCache.data;
    }

    // Capture lines before sending the command
    const linesBefore = session.outputLines.length;
    session.ptyProcess.write('/usage\r');

    // Wait for response (up to 5s)
    const raw = await new Promise<string>((resolve) => {
      let waited = 0;
      const poll = setInterval(() => {
        waited += 300;
        if (session.outputLines.length > linesBefore || waited >= 5000) {
          clearInterval(poll);
          const newLines = session.outputLines.slice(linesBefore).join('\n');
          resolve(newLines);
        }
      }, 300);
    });

    // Best-effort parse
    const flashMatch = raw.match(/flash[^:]*:\s*(\d+)\s*\/\s*(\d+)/i);
    const proMatch = raw.match(/pro[^:]*:\s*(\d+)\s*\/\s*(\d+)/i);

    const data: UsageData = {
      raw,
      flash: flashMatch
        ? { used: parseInt(flashMatch[1]), remaining: parseInt(flashMatch[2]) - parseInt(flashMatch[1]), limit: parseInt(flashMatch[2]) }
        : undefined,
      pro: proMatch
        ? { used: parseInt(proMatch[1]), remaining: parseInt(proMatch[2]) - parseInt(proMatch[1]), limit: parseInt(proMatch[2]) }
        : undefined,
    };

    if (data.flash && data.pro) {
      data.recommended_model = data.flash.remaining >= data.pro.remaining ? 'flash' : 'pro';
    } else if (data.flash) {
      data.recommended_model = 'flash';
    } else if (data.pro) {
      data.recommended_model = 'pro';
    }

    session.usageCache = { data, expiresAt: Date.now() + 60000 };
    return data;
  }

  // ---------------------------------------------------------------------------
  // Batch start
  // ---------------------------------------------------------------------------

  public startBatch(tasks: BatchTask[]): string[] {
    const sessionIds: string[] = tasks.map(() => uuidv4());

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const sessionId = sessionIds[i];

      // Resolve "task_N" depends_on references to actual session IDs
      let dependsOn = task.depends_on;
      if (dependsOn) {
        const m = dependsOn.match(/^task_(\d+)$/);
        if (m) {
          const depIdx = parseInt(m[1]);
          dependsOn = depIdx >= 0 && depIdx < sessionIds.length ? sessionIds[depIdx] : undefined;
        }
      }

      const resolvedTask: BatchTask = { ...task, depends_on: dependsOn };

      if (dependsOn) {
        // Wait for dependency session
        this.pendingDependencies.set(sessionId, { task: resolvedTask, sessionId });
      } else if (this.getActiveConcurrentCount() < MAX_CONCURRENT_SESSIONS) {
        this.startSessionInternal(resolvedTask, sessionId);
      } else {
        this.batchQueue.push({ task: resolvedTask, sessionId });
      }
    }

    return sessionIds;
  }

  public getBatchStatus(sessionIds: string[]): HealthReport[] {
    return sessionIds
      .filter(id => this.sessions.has(id))
      .map(id => this.getSessionHealth(id));
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  public destroy(): void {
    clearInterval(this.cleanupInterval);
    for (const [, session] of this.sessions) {
      this.clearAllTimers(session);
      if (session.fileWatcher) {
        try { session.fileWatcher.close(); } catch { /* ignore */ }
      }
      try {
        if (!session.isExited) session.ptyProcess.kill();
      } catch { /* ignore */ }
    }
    this.sessions.clear();
    this.activeSessionId = null;
  }

  // ---------------------------------------------------------------------------
  // Status evaluation
  // ---------------------------------------------------------------------------

  private evaluateStatus(session: SessionObject): SessionStatus {
    if (session.isExited) return 'done';
    // Sticky states — never overridden by this function
    if (session.status === 'stale') return 'stale';
    if (session.status === 'contract_violated') return 'contract_violated';
    if (session.status === 'error') return 'error';

    // Check for interactive prompts BEFORE honoring 'starting' — a trust dialog
    // or confirmation menu can block the session even before the header appears.
    const lastLine =
      session.rawBuffer.trim() ||
      (session.outputLines.length > 0 ? session.outputLines[session.outputLines.length - 1].trim() : '');

    // Single-line prompt indicators (question mark, Inquirer cursor, y/n, colon)
    if (/(\?|❯|›|\[y\/n\]|\([y\/n]\)|:\s*)$/i.test(lastLine)) return 'waiting_input';

    // Multi-line navigation menus: look at the last 6 lines for ↑/↓ Navigate patterns
    const recentLines = [...session.outputLines.slice(-6), session.rawBuffer].join('\n');
    if (/↑.*↓.*[Nn]avigate|[Nn]avigate\s*·\s*enter|enter\s+[Cc]onfirm|↑\/↓/i.test(recentLines)) {
      return 'waiting_input';
    }

    // Still in startup phase (no header yet, no interactive prompt)
    if (session.status === 'starting') return 'starting';

    if (Date.now() - session.lastDataTime > IDLE_THRESHOLD_MS) return 'idle';
    return 'running';
  }

  // ---------------------------------------------------------------------------
  // Input key parsing
  // ---------------------------------------------------------------------------

  private parseInputKeys(input: string): string {
    return input
      .replace(/<enter>/g, '\r')
      .replace(/<ctrl-c>/g, '\x03')
      .replace(/<tab>/g, '\t')
      .replace(/<up>/g, '\x1b[A')
      .replace(/<down>/g, '\x1b[B')
      .replace(/<left>/g, '\x1b[D')
      .replace(/<right>/g, '\x1b[C')
      .replace(/<esc>/g, '\x1b')
      .replace(/<escape>/g, '\x1b')
      .replace(/<backspace>/g, '\x7f');
  }

  // ---------------------------------------------------------------------------
  // Auto-cleanup of stale/inactive sessions
  // ---------------------------------------------------------------------------

  private cleanupIdleSessions(): void {
    const IDLE_TIMEOUT = 30 * 60 * 1000;
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (now - session.lastActivity > IDLE_TIMEOUT) {
        this.killSession(id);
      }
    }
  }
}
