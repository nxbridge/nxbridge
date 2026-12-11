

let installed,owner={};
export function helperOwner(){return owner;}
export function assertHelperOwner(expected){
  if(expected!==owner)throw Object.assign(Error('Mod helper generation changed before launch'),{code:'helper_generation_changed',uncertain:false,
    model_message:'this helper call did not start: Mod generation changed; check the original operation before retrying'});
}
export function resetHelperHome(){owner={};installed=undefined;}
export async function helperCwd($,expected=helperOwner()){
  assertHelperOwner(expected);
  const root=$.plugin.root;
  if(installed?.root===root)return installed.home;
  let runtime;
  try{runtime=JSON.parse(await $.fs.read(root+'/runtime.json'));}
  catch(error){assertHelperOwner(expected);throw helperStartError('cannot read nxbridge runtime home: '+safeReason(error?.message??error));}
  assertHelperOwner(expected);
  const home=runtime?.home;

  if(typeof home!=='string'||!home||home.includes('\0')||!(/^(?:\/(?!\/)|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(home)||/^\/\/[^/]+\/[^/]+/.test(home)))
    throw helperStartError('nxbridge runtime home is not an absolute path');
  installed={root,home};return home;
}
const safeReason=value=>String(value??'unknown cause').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,512);
export function helperStartError(reason){
  const cause=safeReason(reason);
  return Object.assign(Error('nxbridge helper failed to start: '+cause),{code:'helper_start_failed',uncertain:false,
    helper_start_reason:cause,user_text:'nxbridge 的辅助程序没能启动。',
    model_message:`nxbridge helper failed to start (${cause}); this helper call did not run; check the original operation before retrying`});
}

export function helperSendFailure(error){
  if(error?.code==='helper_start_failed'&&error.uncertain===false&&typeof error.helper_start_reason==='string')return{
    success:false,message:`not sent: nxbridge helper failed to start (${error.helper_start_reason}); nothing sent; retry once; repeats -> tell user`,
    display:'未发送：nxbridge 的辅助程序没能启动，消息没有发出。'};
}
export function helperRunError(error){

  if(error?.name!=='HooksError'&&typeof error?.code==='string'&&
    (error.name==='BridgeError'||typeof error.model_message==='string'&&typeof error.uncertain==='boolean'))return error;

  const prefix='nxbridge: $.process.run(node) failed to start: ';
  if(typeof error?.message==='string'&&error.message.startsWith(prefix))return helperStartError(error.message.slice(prefix.length));
  return helperOutcomeError(error);
}
export function helperOutcomeError(error){
  return Object.assign(Error(error?.message??String(error)),{code:'helper_outcome_unknown',uncertain:true,
    model_message:'connection lost or confirmation timeout; outcome unknown, may have applied; check delivery before retry; resend may duplicate'});
}
export function helperValue(stdout){
  try{return JSON.parse(stdout);}
  catch(error){throw helperOutcomeError(error);}
}
export async function runHelper($,argv,options={},deadline){
  const expected=helperOwner(),cwd=await helperCwd($,expected);

  const launch={...options,cwd,...(deadline?{timeoutMs:deadline.check()}:{})};
  assertHelperOwner(expected);
  try{return await $.process.run(argv,launch);}
  catch(error){throw helperRunError(error);}
}
