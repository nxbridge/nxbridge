import '../../sqlite-warning.js';
import { z } from 'zod';
import { errorLine } from './model-error.js';
import { modContextSchema,modInput } from '../mod/mod-protocol.js';
import {mod} from '../mod/mod-control.js';


async function main():Promise<void>{
  const p=modContextSchema.extend({operation:z.enum(['create','user','get','answer','answer_user','cancel','cancel_turn','origin','wait']),form_lease:z.string().optional(),callId:z.string().optional(),request_id:z.string().optional(),message_id:z.string().optional(),questions:z.unknown().optional(),turn_id:z.string().optional(),tool_use_id:z.string().optional(),task_message_id:z.string().optional(),input:z.unknown().optional()}).strict().parse(await modInput('-'));
  const value=await mod({...p,operation:'question-'+p.operation,turnId:p.turn_id,contextStart:p.contextStart??false});
  process.stdout.write(JSON.stringify(value)+'\n');
}
main().catch(error=>{process.stderr.write(errorLine(error));process.exitCode=1;});
