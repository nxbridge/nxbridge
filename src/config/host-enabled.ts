import type {BridgeConfig,Host} from '../types.js';
import {BridgeError} from '../shared/errors.js';


export function hostEnabled(config:BridgeConfig,host:Host):boolean{
  return config.enabledHosts?.[host]??(host!=='agy'||config.agyRooms!==false);
}

export function hostOffResult(host:Host){
  return{enabled:false,disabled:true,code:'host_disabled',host,
    message:`这个宿主已在配置里关闭；在配置中将 hosts.${host}.enabled 设为 true 后恢复。`};
}

export function requireHostEnabled(config:BridgeConfig,host:Host):void{
  if(!hostEnabled(config,host)){const result=hostOffResult(host);throw Object.assign(new BridgeError(result.code,result.message),{host});}
}
