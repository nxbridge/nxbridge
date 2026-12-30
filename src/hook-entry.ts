import './sqlite-warning.js';
import { hookCommand } from './integration/hooks/hook-command.js';
import { hookClient } from './integration/hooks/hook-client.js';
import { finishPipeClient } from './ipc/local-connection.js';
import { describeError } from './shared/errors.js';

try{await hookCommand(process.argv.slice(3),async(host,input,provided)=>hookClient(host,input,provided,async()=>(await import('./integration/hooks/hook-control.js')).hook(host,input,provided)));}
catch(error){process.exitCode=1;process.stderr.write('nxbridge hook：'+describeError(error)+'\n');}
finally{finishPipeClient();}
