import '../../sqlite-warning.js';
import { errorLine } from './model-error.js';
import { modInput } from '../mod/mod-protocol.js';
import {mod} from '../mod/mod-control.js';
import { modQuestionControlSchema } from './question-control-protocol.js';
import { finishPipeClient } from '../../ipc/local-connection.js';


async function main():Promise<void>{
  const p=modQuestionControlSchema.parse(await modInput('-'));
  const value=await mod({...p,operation:'question-'+p.operation,turnId:p.turn_id,contextStart:p.contextStart??false});
  process.stdout.write(JSON.stringify(value)+'\n');
}
main().catch(error=>{process.stderr.write(errorLine(error));process.exitCode=1;}).finally(finishPipeClient);
