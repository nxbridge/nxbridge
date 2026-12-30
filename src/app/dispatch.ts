import {BridgeError} from '../shared/errors.js';
import {VERSION} from '../version.js';
import type {Host} from '../types.js';
import type {WrapperShell} from '../hosts/shell.js';
import {HELP_TEXT} from './help.js';
import {guardCommandArgs} from './command-args.js';
import {finishPipeClient} from '../ipc/local-connection.js';
const print=(value:unknown)=>process.stdout.write(JSON.stringify(value,null,2)+'\n');
const humanTty=(json:boolean)=>Boolean(process.stdout.isTTY)&&!json;

export const planPluginSetupV1:typeof import('../install/setup.js').planPluginSetupV1=async plan=>
  (await import('../install/setup.js')).planPluginSetupV1(plan);

const pick=(args:string[],name:string):string|undefined=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
function parseCliHost(value:unknown,options:{allowAgy?:boolean;usage:string}):Host{
  const raw=typeof value==='string'?value.trim().toLowerCase():'';
  if(raw==='claude'||raw==='codex')return raw;
  if(options.allowAgy&&(raw==='agy'||raw==='gemini'))return 'agy';
  throw new BridgeError('invalid_arguments',options.usage);
}
export function parseOpenHost(value:unknown,interrupt=false):Host{
  const host=parseCliHost(value,{allowAgy:true,usage:'用法：nxbridge open claude|codex|agy [--member <成员 ID> | --pair <配对 ID> | --session <会话 ID>] [--interrupt（仅 claude 和 agy）]'});
  if(interrupt&&host==='codex')throw new BridgeError('invalid_arguments','只有 open claude 和 open agy 支持 --interrupt。');
  return host;
}


export async function dispatchCommand(command:string|undefined,args:string[]):Promise<void>{
  const guarded=guardCommandArgs(command,args);
  if(guarded.help){process.stdout.write(guarded.help);return;}
  switch(command){
    case 'service':{
      const {runService}=await import('../broker/service.js');
      const {CUSTODY_ENV}=await import('../broker/custody-protocol.js');
      if(process.env[CUSTODY_ENV]){await runService();break;}
      const {installedEntry}=await import('../install/runtime-install.js');
      const {bridgeHome}=await import('../shared/local-paths.js');
      const {CLI_PATH}=await import('../shared/package-location.js');
      const {sameDirectory}=await import('../shared/files.js');
      const {pathToFileURL}=await import('node:url');
      const runtime=installedEntry(bridgeHome());
      if(sameDirectory(runtime.entry,CLI_PATH))await runService();else await import(pathToFileURL(runtime.entry).href);
      break;
    }
    case 'service-launch':{
      const {detachService}=await import('../ipc/ipc.js');
      await detachService();
      break;
    }
    case 'service-resume-upgrade':{
      if(args.length!==1)break;
      const {resumeBrokerUpgrade}=await import('../install/resume-broker-upgrade.js');
      await resumeBrokerUpgrade(args[0]!);
      break;
    }
    case 'broker':
    case 'repair':{
      const {brokerCommand,repairCommand}=await import('./commands/broker-command.js');
      const result=await(command==='broker'?brokerCommand(args):repairCommand(args));
      if(result&&typeof result==='object'&&'error' in result&&result.error)process.exitCode=1;
      if(command==='repair'&&humanTty(args.includes('--json'))){
        const {formatRepairOutput}=await import('./cli-output.js');
        process.stdout.write(formatRepairOutput(result));
      }else print(result);
      break;
    }
    case 'bootstrap':{
      const {bootstrapBackground}=await import('../hosts/background-bootstrap.js');
      const result=await bootstrapBackground();
      process.stdout.write(result.text+'\n');
      break;
    }
    case 'prepare-native':{
      const {bridgeHome}=await import('../shared/local-paths.js');
      const {windowsHookIdentityHelper,windowsHelperStatus}=await import('../process/windows/windows-hook-identity.js');
      if(process.platform==='win32')await windowsHookIdentityHelper(bridgeHome(),30000,true);
      print({version:VERSION,windowsHelper:process.platform==='win32'?windowsHelperStatus(bridgeHome()):null});
      break;
    }
    case 'agy-holder':{

      if(args.length)throw new BridgeError('invalid_arguments','后台持有进程不接受命令行参数。');
      const {runAgyHolder}=await import('../hosts/agy/holder-process-entry.js');
      await runAgyHolder();
      break;
    }
    case 'claude-worker':{
      const {z}=await import('zod');
      const {runClaudeWorker}=await import('../hosts/claude/claude-child.js');
      await runClaudeWorker(z.string().min(1).parse(args[0]));
      break;
    }
    case 'setup':
    case 'update':{
      const {setupArguments,SETUP_HELP}=await import('../install/setup-arguments.js');
      const parsed=setupArguments(args);
      if(parsed.help){process.stdout.write(SETUP_HELP);break;}
      const {setup}=await import('../install/setup.js');
      const ttyHuman=humanTty(parsed.json);
      const {formatBrokerProgressLine,formatSetupOutput}=ttyHuman?await import('./cli-output.js'):{formatBrokerProgressLine:undefined,formatSetupOutput:undefined};
      const result=await setup({...parsed.options,repairLegacy:command==='update'},ttyHuman?{
        progress:message=>{const line=process.stderr.isTTY?formatBrokerProgressLine!(message):message;if(line)process.stderr.write(line+'\n');},
      }:{});
      if(ttyHuman)process.stdout.write(formatSetupOutput!(result,command));else print(result);
      break;
    }
    case 'uninstall':{
      const {uninstall}=await import('../install/setup.js');
      const {bridgeHome}=await import('../shared/local-paths.js');
      const result=await uninstall(undefined,{dryRun:args.includes('--dry-run'),purge:args.includes('--purge')});
      if(humanTty(args.includes('--json'))){
        const {formatUninstallOutput}=await import('./cli-output.js');
        process.stdout.write(formatUninstallOutput(result,bridgeHome()));
      }else print(result);
      break;
    }
    case 'mcp':{
      const {serveMcp}=await import('../integration/mcp/server.js');
      const host=pick(args,'--host');
      await serveMcp(parseCliHost(host,{allowAgy:true,usage:'用法：nxbridge mcp --host claude|codex|agy'}));
      break;
    }
    case 'mod':{
      const {mod}=await import('../integration/mod/mod-control.js');
      const {modInput}=await import('../integration/mod/mod-protocol.js');
      try{print(await mod(await modInput(args[0])));}finally{finishPipeClient();}
      break;
    }
    case 'hook':{
      const {hookCommand}=await import('../integration/hooks/hook-control.js');
      await hookCommand(args).finally(finishPipeClient);
      break;
    }
    case 'agy-hook':{
      const {agyHookCommand}=await import('../integration/hooks/agy-hook.js');
      await agyHookCommand(args[0]).finally(finishPipeClient);
      break;
    }
    case 'codex':{
      const {launchCodex}=await import('../hosts/launch.js');
      process.exitCode=await launchCodex(args);
      break;
    }
    case 'shell-codex':{
      const {z}=await import('zod');
      const {launchCodex}=await import('../hosts/launch.js');
      process.exitCode=await launchCodex(z.array(z.string()).parse(JSON.parse(Buffer.from(args[0]??'','base64').toString('utf8'))));
      break;
    }
    case 'open':{
      const {openPartner}=await import('../hosts/launch.js');
      const {openTarget}=await import('./commands/open-command.js');
      const interrupt=args.includes('--interrupt');
      const openHost=parseOpenHost(args[0],interrupt);
      const target=await openTarget(openHost,args.slice(1).filter(arg=>arg!=='--interrupt'),interrupt);
      if(target)process.exitCode=await openPartner(openHost,{...target,interrupt});
      break;
    }
    case 'confirm-closed':{
      const {confirmClosedCommand,confirmClosedText}=await import('./commands/open-command.js');
      const result=await confirmClosedCommand(args);
      if(humanTty(false))process.stdout.write(confirmClosedText(result)+'\n');
      else print(result);
      break;
    }
    case 'adopt':
    case 'release':{
      const {hostingCommand}=await import('./commands/hosting-command.js');
      print(await hostingCommand(command,args));
      break;
    }
    case 'retire':{
      const {brokerCall}=await import('../ipc/ipc.js');
      if(args.length!==2||args[0]!=='--member'||!args[1])throw new BridgeError('invalid_arguments','用法：nxbridge retire --member <已离开房间或解除配对的后台成员 ID>；重新核验并回收该成员的自有后台。');
      print(await brokerCall('runtime.retire',{peer_id:args[1]},{mutation:true,timeout:30000}));
      break;
    }
    case 'status':{
      const {brokerCall}=await import('../ipc/ipc.js');
      const {formatGlobalStatus}=await import('../integration/mcp/presentation.js');
      const {bridgeHome}=await import('../shared/local-paths.js');
      const {inspectCodexRegistration}=await import('../hosts/codex/codex-registration.js');
      const status={...await brokerCall('status',{inspect_agy_plugin:true}),codexRegistration:await inspectCodexRegistration(bridgeHome())};
      if(args.includes('--json'))print(status);else process.stdout.write(formatGlobalStatus(status));
      break;
    }
    case 'on':
    case 'off':{
      const {brokerCall}=await import('../ipc/ipc.js');
      const {administrativeTarget}=await import('../broker/pairing/admin-target.js');
      const target=parseCliHost(args[0],{allowAgy:true,usage:`用法：nxbridge ${command} claude|codex|agy [--member <成员 ID> | --pair <配对 ID> | --session <会话 ID>]`});
      const selector=args.length>1?await administrativeTarget(args.slice(1)):{};
      print(await brokerCall('member.switch.terminal',{...selector,host:target,enabled:command==='on'},{mutation:true}));
      break;
    }
    case 'doctor':{
      const {diagnose,diagnoseCurrent}=await import('./commands/doctor.js');
      const {administrativeTarget}=await import('../broker/pairing/admin-target.js');
      let current=false,json=false;
      for(const arg of args){
        if(arg==='--current'&&!current)current=true;
        else if(arg==='--json'&&!json)json=true;
        else throw new BridgeError('invalid_arguments','用法：nxbridge doctor [--current] [--json]；--current 只诊断当前原生窗口的配对或房间。');
      }
      const result=current?await diagnoseCurrent(await administrativeTarget([])):await diagnose();
      if(humanTty(json)){
        const {formatDoctorOutput}=await import('./cli-output.js');
        process.stdout.write(formatDoctorOutput(result,{current}));
      }else print(result);
      break;
    }
    case 'config':{
      const {bridgeHome}=await import('../shared/local-paths.js');
      const {configurationCommand}=await import('./commands/config-command.js');
      print(await configurationCommand(bridgeHome(),args));
      break;
    }
    case 'pair':{
      const {pairCommand}=await import('./commands/pair-command.js');
      await pairCommand(args);
      break;
    }
    case 'room':{
      const {roomCommand}=await import('./commands/room-command.js');
      await roomCommand(args);
      break;
    }
    case 'partner-profile':{
      const {formatPartnerProfile,partnerProfileCommand}=await import('./commands/partner-profile-command.js');
      const view=await partnerProfileCommand(args);
      if(args.includes('--json'))print(view);else process.stdout.write(formatPartnerProfile(view as Parameters<typeof formatPartnerProfile>[0]));
      break;
    }
    case 'pause':
    case 'resume':
    case 'unpair':{
      const {brokerCall}=await import('../ipc/ipc.js');
      const {administrativeTarget}=await import('../broker/pairing/admin-target.js');
      print(await brokerCall(command,await administrativeTarget(args), {mutation:true}));
      break;
    }
    case 'reload':{
      const {brokerCall}=await import('../ipc/ipc.js');
      print(await brokerCall('reload',{}, {mutation:true}));
      break;
    }
    case 'restart':{
      const {restartArguments}=await import('../hosts/codex/codex-restart.js');
      const {restartCodexClient:restartCommand,readCodexRestartResult:restartResultCommand}=await import('../hosts/codex/codex-restart-client.js');
      if(args[0]==='codex'&&args[1]==='--result'){
        if(args.length!==3||!args[2]||args[2].startsWith('-'))throw new BridgeError('invalid_arguments','用法：nxbridge restart codex --result <请求 ID>。');
        process.stdout.write((await restartResultCommand(args[2])).text+'\n');
        break;
      }
      const {restartRequestText}=await import('../hosts/codex/codex-restart-text.js');
      const {administrativeTarget}=await import('../broker/pairing/admin-target.js');
      const explicit=restartArguments(args),selector=explicit.partner?{...await administrativeTarget([]),partner:true as const}:Object.keys(explicit).length?explicit:await administrativeTarget([]),result=await restartCommand(selector,undefined,id=>process.stderr.write(restartRequestText(id)+'\n'));
      process.stdout.write(result.text+'\n');
      break;
    }
    case 'recover':{
      const {recoverCommand}=await import('./commands/recover-command.js');
      const {administrativeTarget}=await import('../broker/pairing/admin-target.js');
      if(args[0]!=='codex')throw new BridgeError('invalid_arguments','用法：nxbridge recover codex [目标] --dry-run，或 nxbridge recover codex [目标] --turn <turn ID>（卡住的这一轮，或最近一轮已失败停下）。');
      const turn=pick(args,'--turn'),recycle=args.includes('--recycle'),preview=args.includes('--dry-run');
      const pairedFlags=['--turn','--incident','--revision','--reason'];
      const selector=args.slice(1).filter((arg,index,rest)=>!['--dry-run','--recycle',...pairedFlags].includes(arg)&&!pairedFlags.includes(rest[index-1]??''));
      if(!recycle&&!preview&&!turn)throw new BridgeError('turn_required','恢复需要明确指定 --turn；请先执行 recover codex --dry-run 查看当前目标。');
      if(recycle&&turn)throw new BridgeError('invalid_arguments','用 --recycle 或 --turn 指定一种恢复方式。');
      print(await recoverCommand({...await administrativeTarget(selector),turn_id:turn,preview,...(recycle?{recycle:true as const,
        incident_id:pick(args,'--incident'),evidence_revision:pick(args,'--revision'),reason:pick(args,'--reason')}:{})}));
      break;
    }
    case 'retry':{
      if(args.length!==1)throw new BridgeError('invalid_arguments','用法：nxbridge retry <完整消息 ID>');
      const {brokerCall}=await import('../ipc/ipc.js');
      const result=await brokerCall('retry',{message_id:args[0]},{mutation:true});
      if(!result.recipients)print(result);
      else process.stdout.write((result.recipients.map((item:{message:string})=>item.message).join('\n')||
        '这条消息没有点名的收件人，请在原房间核对。')+'\n');
      break;
    }
    case 'connect':{
      const {brokerCall}=await import('../ipc/ipc.js');
      const {tokenFromEnvironment}=await import('../hosts/launch.js');
      print(await brokerCall('codex.connect',{endpoint:args[0],bearerToken:tokenFromEnvironment(pick(args,'--token-env'))},{timeout:30000}));
      break;
    }
    case 'watch':{
      const {watch}=await import('../integration/mcp/presentation.js');
      await watch({once:args.includes('--once'),json:args.includes('--json')});
      break;
    }
    case 'install-wrapper':
    case 'install-alias':{
      const {installWrapper}=await import('../hosts/shell.js');
      const file=pick(args,'--file');
      if(!file)throw new BridgeError('profile_required','请通过 --file 指定 shell profile。');
      print(installWrapper({file,shell:(pick(args,'--shell')??(process.platform==='win32'?'powershell':'bash')) as WrapperShell}));
      break;
    }
    case 'remove-wrapper':{
      const {removeWrapper}=await import('../hosts/shell.js');
      const file=pick(args,'--file');
      if(!file)throw new BridgeError('profile_required','请通过 --file 指定 shell profile。');
      print(removeWrapper({file}));
      break;
    }

    default:process.stderr.write(HELP_TEXT);throw new BridgeError('unknown_command','未知命令：'+command+'。可用命令见上方说明。');
  }
}
