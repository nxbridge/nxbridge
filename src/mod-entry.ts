import './sqlite-warning.js';
import { mod } from './integration/mod/mod-control.js';
import { errorLine } from './integration/mcp/model-error.js';
import { modInput } from './integration/mod/mod-protocol.js';
import { finishPipeClient } from './ipc/local-connection.js';


Promise.resolve().then(async()=>{
  const result=await mod(await modInput(process.argv[3]));
  process.stdout.write(JSON.stringify(result,null,2)+'\n');
}).catch(error=>{process.stderr.write(errorLine(error));process.exitCode=1;}).finally(finishPipeClient);
