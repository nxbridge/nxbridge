#!/usr/bin/env node
import './sqlite-warning.js';
import {VERSION} from './version.js';
import {HELP_TEXT} from './app/help.js';

async function main():Promise<void>{
  const [command,...args]=process.argv.slice(2);
  if(!command||command==='--help'||command==='help'){process.stdout.write(HELP_TEXT);return;}
  if(command==='--version'||command==='-V'){process.stdout.write(`nxbridge ${VERSION}\n`);return;}
  const {dispatchCommand}=await import('./app/dispatch.js');
  await dispatchCommand(command,args);
}

main().catch(async error=>{const {errorLine}=await import('./integration/mcp/model-error.js');process.stderr.write(errorLine(error,['mod','question-control'].includes(process.argv[2]!)));process.exitCode=1;});
