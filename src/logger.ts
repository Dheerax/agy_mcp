import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { LogEntry } from './types.js';

export const BRIDGE_DIR = path.join(os.homedir(), '.agy-bridge');
const LOG_FILE = path.join(BRIDGE_DIR, 'logs', 'bridge.log');
const MAX_BUFFER = 10000;

let logBuffer: LogEntry[] = [];
let dirEnsured = false;

function ensureDir(): void {
  if (dirEnsured) return;
  try {
    fs.mkdirSync(path.join(BRIDGE_DIR, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(BRIDGE_DIR, 'checkpoints'), { recursive: true });
    dirEnsured = true;
  } catch { /* ignore */ }
}

export function log(
  event: string,
  opts: {
    session_id?: string;
    duration_ms?: number;
    tool?: string;
    input_summary?: string;
    output_summary?: string;
    error?: string;
    level?: LogEntry['level'];
  } = {}
): void {
  ensureDir();
  const entry: LogEntry = {
    timestamp: Date.now(),
    level: opts.level ?? 'info',
    event,
    ...opts,
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_BUFFER) {
    logBuffer = logBuffer.slice(-MAX_BUFFER);
  }
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  } catch { /* ignore */ }
}

export function getRecentLogs(sessionId?: string, lastN = 100): LogEntry[] {
  const entries = sessionId
    ? logBuffer.filter(e => e.session_id === sessionId)
    : logBuffer;
  return entries.slice(-lastN);
}

export function writeRawLog(sessionId: string, data: string): void {
  if (process.env.AGY_DEBUG !== 'true') return;
  ensureDir();
  try {
    fs.appendFileSync(path.join(BRIDGE_DIR, 'logs', `${sessionId}.raw.log`), data);
  } catch { /* ignore */ }
}
