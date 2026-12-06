import {statSync} from 'node:fs';
import path from 'node:path';
import {BridgeError,describeError} from '../shared/errors.js';


export class ConfigurationReload {
  private stamp?:string;
  private checkedAt=Number.NEGATIVE_INFINITY;
  private probingError?:string;
  private failedStamp?:string;
  private result:{appliedAt?:number;error?:string}={};
  constructor(private home:string,private now=Date.now){this.stamp=this.signature();}
  private signature():string|undefined{
    try{
      const stamp=(name:string)=>{
        try{const stat=statSync(path.join(this.home,name));return[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs];}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      };
      const user=stamp('config.toml'),managed=stamp('config.managed.toml');
      const legacy=user||managed?undefined:stamp('config.json');
      this.probingError=undefined;return JSON.stringify([user,managed,legacy]);
    }catch(error){this.probingError=describeError(error).slice(0,1200);}
  }
  get status(){return{...this.result,...(this.probingError?{error:this.probingError}:{})};}
  private applied(stamp:string|undefined,at?:number):void{
    this.stamp=stamp;this.failedStamp=undefined;this.result={appliedAt:at};
  }
  apply(apply:()=>void):void{

    const current=this.signature();
    apply();this.applied(current,this.now());
  }
  poll(apply:()=>void|boolean):'unchanged'|'applied'|'failed'{
    const now=this.now();if(now>=this.checkedAt&&now-this.checkedAt<1000)return'unchanged';this.checkedAt=now;
    const previousError=this.probingError,current=this.signature();
    if(current===undefined)return this.probingError===previousError?'unchanged':'failed';
    if(current===this.stamp)return'unchanged';
    try{
      const changed=apply()!==false;
      this.applied(current,changed?now:this.result.appliedAt);return changed?'applied':'unchanged';
    }
    catch(error){
      if(error instanceof BridgeError&&error.code==='invalid_config')this.stamp=current;
      const message=describeError(error).slice(0,1200);
      const repeated=this.failedStamp===current&&this.result.error===message;
      this.failedStamp=current;this.result={...this.result,error:message};return repeated?'unchanged':'failed';
    }
  }
}
