export interface LineHandlers {
  line:(line:string)=>void;

  overflow?:(length:number)=>void;

  stopped?:()=>boolean;
}


export function lineSplitter(maxLine:number|(()=>number),handlers:LineHandlers):(chunk:string)=>void{
  let partial='',partialBytes=0,dropping=false;
  const limit=()=>typeof maxLine==='function'?maxLine():maxLine;
  const length=(piece:string)=>partialBytes+Buffer.byteLength(piece)-
    (partial.length&&piece.length&&partial.charCodeAt(partial.length-1)>=0xd800&&partial.charCodeAt(partial.length-1)<=0xdbff&&piece.charCodeAt(0)>=0xdc00&&piece.charCodeAt(0)<=0xdfff?2:0);
  return chunk=>{
    let start=0,at:number;
    while((at=chunk.indexOf('\n',start))>=0){
      const piece=chunk.slice(start,at);start=at+1;
      if(dropping)dropping=false;
      else{
        const bytes=length(piece),line=bytes<=limit()?partial+piece:'';partial='';partialBytes=0;
        if(bytes>limit())handlers.overflow?.(bytes);else if(line)handlers.line(line);
      }
      if(handlers.stopped?.())return;
    }
    if(dropping)return;
    const tail=start?chunk.slice(start):chunk,bytes=length(tail);
    if(bytes>limit()){partial='';partialBytes=0;dropping=true;handlers.overflow?.(bytes);}
    else{partial+=tail;partialBytes=bytes;}
  };
}
