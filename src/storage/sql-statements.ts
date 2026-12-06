import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { BridgeError } from '../shared/errors.js';

const statements=new WeakMap<DatabaseSync,{cache:Map<string,StatementSync>;transaction:boolean}>();

const MAX_STATEMENTS=256;
function connectionState(db:DatabaseSync){
  let state=statements.get(db);
  if(!state){state={cache:new Map(),transaction:false};statements.set(db,state);}
  return state;
}

export function assertSqliteTransaction(db:DatabaseSync):void{
  if(!db.isTransaction)throw new BridgeError('storage_transaction_rolled_back','SQLite 已回滚当前事务。');
}


export function requireSqliteTransaction(db:DatabaseSync,transaction:boolean):void{connectionState(db).transaction=transaction;}


export function statement(db:DatabaseSync,sql:string):StatementSync{
  const {cache,transaction}=connectionState(db);if(transaction)assertSqliteTransaction(db);
  const known=cache.get(sql);if(known)return known;
  const prepared=db.prepare(sql);
  if(cache.size>=MAX_STATEMENTS)cache.delete(cache.keys().next().value!);
  cache.set(sql,prepared);return prepared;
}


export function rollbackSqlite(db:DatabaseSync,savepoint?:string):void{
  if(!db.isOpen||!db.isTransaction)return;
  try{
    if(savepoint){db.exec('ROLLBACK TO '+savepoint);db.exec('RELEASE '+savepoint);}
    else db.exec(                          embeddedSource("sql", `ROLLBACK`));
  }catch{                              }
}
