import { CodexAdapter } from '../hosts/codex/adapter.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { AgyAdapter } from '../hosts/agy/adapter.js';
import type { OwnedIdentity } from '../process/process-stop.js';
import type { BridgeConfig, Host } from '../types.js';
import type { Adapters } from './coordinator.js';

interface AdapterOptions {config:BridgeConfig;home:string;startupBroker:OwnedIdentity}


const adapterFactories={
  codex:({config,home,startupBroker})=>new CodexAdapter(config,home,startupBroker),
  claude:({config,home})=>new ClaudeAdapter(config,home),
  agy:({home})=>new AgyAdapter(home),
} satisfies { [H in Host]:(options:AdapterOptions)=>Adapters[H] };

export function createHostAdapters(options:AdapterOptions):Adapters{
  return{codex:adapterFactories.codex(options),claude:adapterFactories.claude(options),agy:adapterFactories.agy(options)};
}
