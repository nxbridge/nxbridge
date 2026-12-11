
export const QUIET_MS=5*60*1000;
export interface StatusVisibility {quiet?:boolean;since?:number}
export interface AutomaticStatusTiming {since?:number;until?:number;hasTimeText?:boolean;clockKey?:string}

const timestamp=(value:number|undefined):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;


export function applyStatusVisibility<T extends StatusVisibility&{zh:string;en:string}>(problem:T,timing:AutomaticStatusTiming,now:number):T&StatusVisibility{
  if(!timestamp(timing.since))return problem;
  const since=timing.since,elapsed=Math.max(0,now-since),hasEnd=timestamp(timing.until);
  const quiet=elapsed<QUIET_MS&&!(hasEnd&&timing.until!-now>=QUIET_MS);
  const result={...problem,quiet,since};
  if(!quiet&&!hasEnd&&!timing.hasTimeText&&elapsed>=QUIET_MS){
    const minutes=Math.floor(elapsed/60000);
    result.zh=result.zh.replace(/。$/,'')+`（已持续 ${minutes} 分钟）。`;
    result.en+=` (ongoing for ${minutes} min)`;
  }
  return result;
}

export const visibleStatusProblems=<T extends StatusVisibility&{zh:string;en:string}>(problems:readonly T[]):T[]=>problems.filter(problem=>problem?.quiet!==true);
export const statusProblemModelText=(problem:StatusVisibility&{en:string}):string=>
  problem.en+(problem.quiet?' (auto; don\'t relay to user)':'');


export class StatusQuietClock {
  private scopes=new Map<string,Map<string,number>>();
  observe(scope:string,keys:readonly string[],now:number):ReadonlyMap<string,number>{
    const previous=this.scopes.get(scope),current=new Map<string,number>();
    for(const key of keys)current.set(key,previous?.get(key)??now);
    if(current.size)this.scopes.set(scope,current);else this.scopes.delete(scope);
    return current;
  }
}
