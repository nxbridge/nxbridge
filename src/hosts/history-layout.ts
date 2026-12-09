import type {Host} from '../types.js';

export const historyStores={
  codex:['sessions','archived_sessions'],
  claude:['projects'],
  agy:[],
} as const satisfies Record<Host,readonly string[]>;
