import {homedir} from 'node:os';
import path from 'node:path';
import {readJson} from '../../shared/files.js';

export const AGY_CONTEXT_TARGET = 500000;

function setting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return env[name];
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

function overrideTokens(value: string | undefined, capacity: number): number | undefined {
  const match = /^(\d+(?:\.\d+)?|\.\d+)([kKmM%]?)$/.exec(value?.trim() ?? '');
  if (!match || (!match[2] && match[1]!.includes('.'))) return;
  const amount = Number(match[1]), suffix = match[2]!.toLowerCase();
  const multiplier = suffix === '%' ? capacity / 100 : suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : 1;
  const tokens = Math.floor(amount * multiplier);
  if (Number.isSafeInteger(tokens) && tokens > 0 && tokens <= capacity) return tokens;
}


export function agyContextPreferences(env: NodeJS.ProcessEnv) {
  const directory = setting(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || homedir();
  return {
    settingsFile: path.join(directory, '.gemini', 'antigravity-cli', 'settings.json'),
    override: setting(env, 'AGY_CLI_AUTO_COMPACT_OVERRIDE'),
  };
}

export function agyContextAllowsCompaction(preferences:ReturnType<typeof agyContextPreferences>,capacity:number):boolean {
  if (capacity < AGY_CONTEXT_TARGET) return false;
  const override = overrideTokens(preferences.override, capacity);
  if (override !== undefined && override < AGY_CONTEXT_TARGET) return false;
  try {
    const configured = readJson<{contextWindow?: unknown}>(preferences.settingsFile)?.contextWindow;
    const window = typeof configured === 'string' ? configured.toUpperCase() : configured;
    return window === undefined || window === '' || window === '512K' || window === '900K';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
