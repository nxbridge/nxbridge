import net from 'node:net';


const key=Symbol.for('nxbridge.pendingPipeConnections');
const shared=globalThis as typeof globalThis&{[key]?:Map<string,Set<net.Socket>>};




export function createLocalConnection(address:string):net.Socket{
  if(process.platform!=='win32')return net.createConnection(address);
  const pipes=shared[key]??=new Map<string,Set<net.Socket>>();
  const name=address.toLowerCase();
  const queue=pipes.get(name)??new Set<net.Socket>();
  const socket=queue.size?new net.Socket():net.createConnection(address);
  queue.add(socket);
  pipes.set(name,queue);
  const release=()=>{
    socket.off('connect',release);
    socket.off('close',release);
    const active=queue.values().next().value===socket;
    queue.delete(socket);
    if(!active)return;
    const next=queue.values().next().value;

    if(!next)pipes.delete(name);
    else if(!next.destroyed)next.connect(address);
  };
  socket.once('connect',release);
  socket.once('close',release);
  return socket;
}



export function finishPipeClient():void{
  const pipes=shared[key];
  if(!pipes?.size)return;
  const pending=[...pipes.values()].map(queue=>({queue,first:queue.values().next().value!}));
  setTimeout(()=>{
    if(process.stdout.writableLength||process.stderr.writableLength)return;
    if(pending.some(({queue,first})=>queue.has(first)))process.exit(process.exitCode??0);
  },1000).unref();
}
