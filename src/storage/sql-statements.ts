import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { BridgeError } from '../shared/errors.js';
import {storeWork} from '../shared/workload.js';

type Rows=ReturnType<StatementSync['get']>|ReturnType<StatementSync['all']>;

export function sqliteText(value:unknown):string{
  const bytes=value as Uint8Array;
  return Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString('utf8');
}
interface Observation {
  rows:Map<string,Rows>;
  decoded:WeakMap<object,unknown>;
  version?:number;
  verifyVersion:boolean;
}
const statements=new WeakMap<DatabaseSync,{cache:Map<string,StatementSync>;transaction:boolean;observation?:Observation;retained?:Observation;tracked?:boolean}>();

const MAX_STATEMENTS=256;

const MAX_RETAINED_ROWS=8192;
function connectionState(db:DatabaseSync){
  let state=statements.get(db);
  if(!state){state={cache:new Map(),transaction:false};statements.set(db,state);}
  return state;
}

export function assertSqliteTransaction(db:DatabaseSync):void{
  if(!db.isTransaction)throw new BridgeError('storage_transaction_rolled_back','SQLite 已回滚当前事务。');
}


export function requireSqliteTransaction(db:DatabaseSync,transaction:boolean):void{
  const state=connectionState(db);
  state.transaction=transaction;
  if(transaction&&state.observation)state.observation.verifyVersion=true;
}


export function trackObservedWrites(db:DatabaseSync,rooms:boolean):void{
  const state=connectionState(db);
  if(state.tracked)return;
  db.function('invalidate_observation',{varargs:true},(...keys)=>{
    const rows=(state.observation??state.retained)?.rows;
    if(rows?.size)for(const key of keys)if(typeof key==='string'){
      if(rows.delete(key))storeWork.obsInvalidations++;
      if((key==='pairs'||key==='peers')&&rows.delete('pairedUserSessions'))storeWork.obsInvalidations++;
    }
    return null;
  });

  db.exec(                          embeddedSource("sql", `PRAGMA recursive_triggers=ON`));
  for(const op of ['INSERT','UPDATE','DELETE']){
    const row=op==='DELETE'?'OLD':'NEW';
    const values=(column:string)=>op==='UPDATE'?`OLD.${column},NEW.${column}`:`${row}.${column}`;
    const changed=(...columns:string[])=>op==='UPDATE'?columns.map(c=>`OLD.${c} IS NOT NEW.${c}`).join(' OR '):'1';

    const invalidate=(keys:(source:string)=>string,...columns:string[])=>`SELECT invalidate_observation(${keys(row)});`+
      (op==='UPDATE'&&columns.length?`SELECT invalidate_observation(${keys('OLD')}) WHERE ${changed(...columns)};`:'');
    const watch=(table:string,body:string,when='1')=>db.exec(`CREATE TEMP TRIGGER observe_${table}_${op}
      AFTER ${op} ON main.${table} WHEN ${when} BEGIN ${body} END`);
    watch('settings',invalidate(r=>`'setting:'||${r}.key`,'key'));
    watch('questions',`SELECT invalidate_observation('activeQuestions','waitingQuestions');`);

    watch('endpoints',invalidate(r=>`'endpoints','activeEndpoints','daemonEndpoints','windowEndpoints','hookUncertainEndpoints','hookWindows','hookEndpoints','endpoints:'||${r}.peer_id,'activeEndpoints:'||${r}.peer_id`,'peer_id'));
    watch('window_bindings',invalidate(r=>`'bindings','hookWindows','hookEndpoints','window:'||${r}.key,'binding:'||${r}.peer_id`,'key','peer_id'));

    const peer=invalidate(r=>`'peers','windowPeers','windowEndpoints','hookWindows','hookEndpoints','peer:'||${r}.id`,'id');
    if(!rooms){
      watch('peers',peer);
      watch('pairs',invalidate(r=>`'pairs','pairFor:'||${r}.claude,'pairFor:'||${r}.codex`,'claude','codex'));
      continue;
    }

    const partners=(source:string,where:string)=>`
      SELECT invalidate_observation('pairs','pairFor:'||m.peer_id)
      FROM ${source} CROSS JOIN room_members m ON m.room_id=r.id AND m.left_at IS NULL
      WHERE ${where} AND r.kind='pair' AND r.archived=0;`;
    watch('peers',peer+partners('room_members self CROSS JOIN rooms r ON r.id=self.room_id',
      `(${changed('id','host')}) AND self.peer_id IN (${values('id')}) AND self.left_at IS NULL`));
    watch('room_members',invalidate(r=>`'activeGroupMembers','cooperationFor:'||${r}.peer_id,'pairFor:'||${r}.peer_id,'roomMembers:'||${r}.room_id`,'peer_id','room_id')+
      partners('rooms r',`r.id IN (${values('room_id')})`));

    watch('rooms',invalidate(r=>`'activeGroupMembers','roomMembers:'||${r}.id`,'id')+`
      SELECT invalidate_observation('pairs') WHERE 'pair' IN (${values('kind')});
      SELECT invalidate_observation('cooperationFor:'||peer_id,'pairFor:'||peer_id)
      FROM room_members WHERE room_id IN (${values('id')}) AND left_at IS NULL;`,
      changed('id','kind','paused','archived','created_at','rowid'));
  }
  state.tracked=true;
}


export function withSqliteObservation<T>(db:DatabaseSync,work:()=>T):T{
  const state=connectionState(db);
  if(state.observation)return work();
  const retain=state.tracked&&(state.transaction||!db.isTransaction);
  const scope:Observation=retain&&state.retained||{rows:new Map(),decoded:new WeakMap(),verifyVersion:true};
  state.retained=undefined;
  scope.verifyVersion=true;
  state.observation=scope;
  try{return work();}
  finally{
    state.observation=undefined;
    if(retain){
      if(scope.rows.size>MAX_RETAINED_ROWS){
        const keys=scope.rows.keys();
        while(scope.rows.size>MAX_RETAINED_ROWS)scope.rows.delete(keys.next().value!);
      }
      state.retained=scope;
    }
  }
}


export function observedRows<T extends Rows>(db:DatabaseSync,key:string,read:()=>T):T{
  const {observation:scope,transaction}=connectionState(db);
  if(!scope){storeWork.obsUncached++;recordScan(key);return read();}
  if(transaction)assertSqliteTransaction(db);

  if(key.includes('\0'))return read();
  if(scope.verifyVersion){
    const version=Number(statement(db,'PRAGMA data_version').get()!.data_version);
    if(version!==scope.version)scope.rows.clear();
    scope.version=version;scope.verifyVersion=false;
  }
  if(scope.rows.has(key)){storeWork.obsHit++;return scope.rows.get(key) as T;}
  storeWork.obsMiss++;
  recordScan(key);
  const rows=read();
  scope.rows.set(key,rows);
  return rows;
}


function recordScan(key:string){
  switch(key){
    case'peers':storeWork.peersScans++;break;
    case'endpoints':storeWork.endpointsScans++;break;
    case'activeEndpoints':storeWork.activeEndpointsScans++;break;
    case'pairs':storeWork.pairsScans++;break;
    case'waitingQuestions':storeWork.waitingQuestionsScans++;break;
  }
}


function copyJson<T>(value:T):T{
  if(!value||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(copyJson) as T;
  const result={...value};
  for(const key in result)if(typeof result[key]==='object')result[key]=copyJson(result[key]);
  return result;
}


export function observedJson<T>(db:DatabaseSync,row:object|null,raw:string):T;
export function observedJson<T>(db:DatabaseSync,row:object|null,raw:string,include:((value:Readonly<T>)=>boolean)|undefined):T|undefined;
export function observedJson<T>(db:DatabaseSync,row:object|null,raw:string,include?:(value:Readonly<T>)=>boolean):T|undefined{
  const cache=row&&connectionState(db).observation?.decoded;

  if(!row||!cache||raw.length>4096){
    storeWork.jsonParse++;
    const value=JSON.parse(raw) as T;
    return include&&!include(value)?undefined:value;
  }
  let value=cache.get(row);
  if(value===undefined){storeWork.jsonParse++;value=JSON.parse(raw);cache.set(row,value);}
  if(include&&!include(value as T))return;
  storeWork.copyJson++;
  return copyJson(value) as T;
}


export function statement(db:DatabaseSync,sql:string):StatementSync{
  const {cache,transaction}=connectionState(db);if(transaction)assertSqliteTransaction(db);
  const known=cache.get(sql);if(known)return known;
  const prepared=db.prepare(sql);
  if(cache.size>=MAX_STATEMENTS)cache.delete(cache.keys().next().value!);
  cache.set(sql,prepared);return prepared;
}


export function rollbackSqlite(db:DatabaseSync,savepoint?:string):void{

  const state=connectionState(db);
  (state.observation??state.retained)?.rows.clear();
  if(!db.isOpen||!db.isTransaction)return;
  try{
    if(savepoint){db.exec('ROLLBACK TO '+savepoint);db.exec('RELEASE '+savepoint);}
    else db.exec(                          embeddedSource("sql", `ROLLBACK`));
  }catch{                              }
}
