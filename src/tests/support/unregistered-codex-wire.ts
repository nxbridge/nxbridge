import {readFileSync,renameSync,writeFileSync} from 'node:fs';
import type {IncomingMessage} from 'node:http';
import {WebSocketServer} from 'ws';
import {codexInitializeResult} from './registration.js';

const [, , port, file, mode, tokenFile, runtimeFile]=process.argv,ready=file!;
const authorization='Bearer '+readFileSync(tokenFile!,'utf8').trim();
const ids=mode==='empty'||mode==='create-disconnect'?[]:mode==='multiple'?['thread-a','thread-b']:['thread-a'];
const server=new WebSocketServer({host:'127.0.0.1',port:Number(port),
  verifyClient:({req}:{req:IncomingMessage})=>req.headers.authorization===authorization});
server.on('listening',()=>{
  writeFileSync(ready+'.tmp',String(process.pid),'utf8');
  renameSync(ready+'.tmp',ready);
});
server.on('connection',socket=>socket.on('message',raw=>{
  const {id,method,params}=JSON.parse(String(raw));
  if(id===undefined)return;
  let result:unknown;
  if(method==='initialize')result=codexInitializeResult;
  else if(method==='thread/loaded/list')result={data:ids};
  else if(method==='thread/start'&&mode==='create-disconnect'&&!ids.length){
    const runtime=JSON.parse(readFileSync(runtimeFile!,'utf8'));
    if(runtime.unregisteredCreation?.attempt&&runtime.unregisteredCreation?.cwd===params.cwd){
      ids.push('thread-a');socket.terminate();return;
    }
    socket.send(JSON.stringify({id,error:{code:-32602,message:'提交前没有写入创建归属'}}));return;
  }
  else if(method==='thread/read'&&ids.includes(params.threadId))result={thread:{id:params.threadId,cwd:process.cwd(),status:{type:mode==='busy'?'active':'idle'}}};
  else if(method==='thread/turns/list'&&ids.includes(params.threadId))result={data:[]};
  else{socket.send(JSON.stringify({id,error:{code:-32601,message:'隔离夹具不执行此原生操作'}}));return;}
  socket.send(JSON.stringify({id,result}));
}));
