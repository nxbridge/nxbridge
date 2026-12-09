import './sqlite-warning.js';
import { serveMcp } from './integration/mcp/server.js';
import {BridgeError} from './shared/errors.js';
import { errorLine } from './integration/mcp/model-error.js';


const args=process.argv.slice(2),host=args[args.indexOf('--host')+1];
Promise.resolve().then(()=>{
  if(args[0]!=='mcp'||!args.includes('--host')||host!=='claude'&&host!=='codex'&&host!=='agy')throw new BridgeError('invalid_arguments','MCP 入口需要 mcp --host claude、codex 或 agy。');
  return serveMcp(host);
}).catch(error=>{process.stderr.write(errorLine(error,false));process.exitCode=1;});
