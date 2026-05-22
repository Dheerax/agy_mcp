export type SessionStatus =
  | "starting"
  | "running"
  | "idle"
  | "waiting_input"
  | "stale"
  | "done"
  | "error"
  | "contract_violated";

export interface TaskContract {
  max_duration_seconds?: number;
  allowed_paths?: string[];
  max_files_created?: number;
  success_pattern?: string;
  forbidden_commands?: string[];
}

export interface ContractViolation {
  timestamp: number;
  rule: string;
  detail: string;
}

export type OperationType = 'file_create' | 'file_modify' | 'file_delete' | 'command' | 'output';

export interface OperationLogEntry {
  timestamp: number;
  type: OperationType;
  target?: string;
  summary: string;
}

export interface FileChangeEntry {
  type: 'create' | 'modify' | 'delete';
  timestamp: number;
  path: string;
}

export interface UsageData {
  flash?: { used: number; remaining: number; limit: number };
  pro?: { used: number; remaining: number; limit: number };
  recommended_model?: 'flash' | 'pro';
  raw: string;
}

export interface CheckpointData {
  checkpoint_id: string;
  session_id: string;
  task: string;
  model?: string;
  workdir: string;
  operation_log: OperationLogEntry[];
  file_changes: FileChangeEntry[];
  output_tail: string[];
  timestamp: number;
}

export interface BatchTask {
  task: string;
  model?: string;
  contract?: TaskContract;
  workdir?: string;
  /** session_id of an existing session, or "task_N" (0-based index) within the same batch */
  depends_on?: string;
}

export interface LogEntry {
  timestamp: number;
  level: 'info' | 'warn' | 'error' | 'debug';
  event: string;
  session_id?: string;
  duration_ms?: number;
  tool?: string;
  input_summary?: string;
  output_summary?: string;
  error?: string;
}

export interface ClassificationResult {
  should_delegate: boolean;
  reason: string;
  recommended_model: 'flash' | 'pro';
  estimated_complexity: 'low' | 'medium' | 'high';
  delegation_strategy: 'single_session' | 'multi_session' | 'none';
}

export interface HealthReport {
  session_id: string;
  status: SessionStatus;
  uptime_seconds: number;
  last_activity_seconds_ago: number;
  output_line_count: number;
  recovery_attempts: number;
  contract_violations: ContractViolation[];
  file_changes_count: number;
  operation_log_count: number;
  is_active: boolean;
  exit_code?: number;
}
