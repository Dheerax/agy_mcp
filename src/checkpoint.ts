import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { CheckpointData } from './types.js';
import { BRIDGE_DIR } from './logger.js';

const CHECKPOINTS_DIR = path.join(BRIDGE_DIR, 'checkpoints');

export function saveCheckpoint(data: Omit<CheckpointData, 'checkpoint_id'>): string {
  const checkpoint_id = uuidv4();
  const checkpoint: CheckpointData = { ...data, checkpoint_id };
  try {
    fs.mkdirSync(CHECKPOINTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(CHECKPOINTS_DIR, `${checkpoint_id}.json`),
      JSON.stringify(checkpoint, null, 2)
    );
  } catch { /* ignore write errors */ }
  return checkpoint_id;
}

export function loadCheckpoint(checkpoint_id: string): CheckpointData | null {
  try {
    const raw = fs.readFileSync(path.join(CHECKPOINTS_DIR, `${checkpoint_id}.json`), 'utf-8');
    return JSON.parse(raw) as CheckpointData;
  } catch {
    return null;
  }
}

export function listCheckpoints(): CheckpointData[] {
  try {
    const files = fs.readdirSync(CHECKPOINTS_DIR).filter(f => f.endsWith('.json'));
    return files
      .map(f => {
        try {
          return JSON.parse(fs.readFileSync(path.join(CHECKPOINTS_DIR, f), 'utf-8')) as CheckpointData;
        } catch {
          return null;
        }
      })
      .filter((c): c is CheckpointData => c !== null)
      .sort((a, b) => b.timestamp - a.timestamp);
  } catch {
    return [];
  }
}

export function deleteCheckpoint(checkpoint_id: string): boolean {
  try {
    fs.unlinkSync(path.join(CHECKPOINTS_DIR, `${checkpoint_id}.json`));
    return true;
  } catch {
    return false;
  }
}
