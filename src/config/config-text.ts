
type Entry={key:string;value:unknown;source:string;safe?:boolean;editable?:boolean;shadowed?:unknown};
type Change={key:string;operation:'set'|'unset';before?:unknown;after?:unknown};
const SOURCES:Record<string,string>={'user-toml':'手写 config.toml','managed-toml':'自动保存','legacy-json':'旧版配置','default':'默认值'};
const shown=(value:unknown)=>value===undefined||value===null?'（未设置）':typeof value==='string'?value:JSON.stringify(value);
const validity=(expiresAt:number,now:number)=>{
  const minutes=Math.floor((expiresAt-now)/60000);
  return minutes>=1?'还剩 '+minutes+' 分钟有效':'1 分钟内过期';
};
const diffLines=(diff:Change[])=>diff.map(change=>`- ${change.key}：${shown(change.before)} → ${change.operation==='unset'?'（取消设置，恢复默认）':shown(change.after)}`);

export function configurationText(value:unknown,now=Date.now()):string|undefined{
  if(!value||typeof value!=='object')return;
  const v=value as Record<string,any>;
  if(Array.isArray(v.entries)){
    const lines=(v.entries as Entry[]).map(entry=>`- ${entry.key} = ${shown(entry.value)}（${SOURCES[entry.source]??entry.source}${entry.safe===false?'，敏感':''}${entry.editable===false?'，不能在这里改':''}${entry.shadowed!==undefined?'，自动保存的 '+shown(entry.shadowed)+' 被手写值覆盖':''}）`);
    const warnings=Array.isArray(v.warnings)&&v.warnings.length?['', '提醒：',...v.warnings.map((warning:unknown)=>'- '+String(warning))]:[];
    return['nxbridge 配置（'+String(v.userFile??v.file??'')+'）：',...lines,...warnings].join('\n');
  }
  if(typeof v.key==='string'&&'source' in v)return`${v.key} = ${shown(v.value)}（${SOURCES[v.source]??v.source}${v.safe===false?'，敏感':''}）`;
  if(Array.isArray(v.diff)&&typeof v.confirmation==='string')
    return['待确认的配置变更（'+validity(Number(v.expiresAt),now)+'）：',...diffLines(v.diff),'','核对无误后，在本窗口输入下面这一行确认：',v.confirmation].join('\n');
  if(v.status==='needs_confirmation'&&Array.isArray(v.diff))
    return['以下改动需要你确认（'+validity(Number(v.expiresAt),now)+'）：',...diffLines(v.diff),'','在本窗口输入 '+String(v.review)+' 查看确认行。'].join('\n');
  if(typeof v.changed==='boolean')return v.changed?(Array.isArray(v.keys)&&v.keys.length?'已修改：'+v.keys.join('、')+'。':'')+String(v.notice??'已保存。'):'配置没有变化。';
}
