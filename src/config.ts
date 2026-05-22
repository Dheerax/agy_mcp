import fs from 'fs';
import path from 'path';
import os from 'os';

export interface AgyConfig {
  mode: 'on' | 'off';
  effort_level: 'low' | 'medium' | 'high';
  default_model: 'auto' | 'flash' | 'pro';
}

const CONFIG_PATH = path.join(os.homedir(), '.agy-bridge', 'config.json');

const DEFAULTS: AgyConfig = { mode: 'on', effort_level: 'medium', default_model: 'auto' };

export function readConfig(): AgyConfig {
  let cfg: AgyConfig;
  try {
    cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) };
  } catch {
    cfg = { ...DEFAULTS };
  }
  if (process.env.AGY_MODE === 'on' || process.env.AGY_MODE === 'off') cfg.mode = process.env.AGY_MODE;
  if (process.env.AGY_EFFORT === 'low' || process.env.AGY_EFFORT === 'medium' || process.env.AGY_EFFORT === 'high') cfg.effort_level = process.env.AGY_EFFORT;
  if (process.env.AGY_MODEL === 'auto' || process.env.AGY_MODEL === 'flash' || process.env.AGY_MODEL === 'pro') cfg.default_model = process.env.AGY_MODEL;
  return cfg;
}

export function writeConfig(updates: Partial<AgyConfig>): AgyConfig {
  const next = { ...readConfig(), ...updates };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2));
  return next;
}
