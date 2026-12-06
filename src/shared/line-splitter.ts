export interface LineHandlers {
  line:(line:string)=>void;

  overflow?:(length:number)=>void;

  stopped?:()=>boolean;
}


export function lineSplitter(maxLine:number|(()=>number),handlers:LineHandlers):(chunk:string)=>void{
  let partial='',dropping=false;
  const limit=()=>typeof maxLine==='function'?maxLine():maxLine;
  return chunk=>{
    let start=0,at:number;
    while((at=chunk.indexOf('\n',start))>=0){
      const piece=chunk.slice(start,at);start=at+1;
      if(dropping)dropping=false;
      else{
        const line=partial+piece;partial='';
        if(line.length>limit())handlers.overflow?.(line.length);else if(line)handlers.line(line);
      }
      if(handlers.stopped?.())return;
    }
    if(dropping)return;
    partial+=start?chunk.slice(start):chunk;
    if(partial.length>limit()){const length=partial.length;partial='';dropping=true;handlers.overflow?.(length);}
  };
}
