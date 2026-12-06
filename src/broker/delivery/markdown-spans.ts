interface Range {start:number;end:number}
interface Inline extends Range {contentStart:number;contentEnd:number;kind:'code'|'quote'}


export function trimTrailingPunctuation(text:string,punctuation:string):string{
  let end=text.length;
  while(end>0&&punctuation.includes(text[end-1]!))end--;
  return text.slice(0,end);
}


export function* markdownProse(text:string):Iterable<Range>{
  let from=0,line=0,fence:{char:string;length:number;quotes:number}|undefined;
  while(line<text.length){
    const newline=text.indexOf('\n',line),next=newline<0?text.length:newline+1,end=(newline<0?text.length:newline)-(text[(newline<0?text.length:newline)-1]==='\r'?1:0);
    let at=line,quotes=0;
    for(;;){
      let spaces=0;while(spaces<3&&text[at]===' '){at++;spaces++;}
      if(text[at]!=='>')break;
      quotes++;at++;if(text[at]===' '||text[at]==='\t')at++;
    }
    if(fence&&quotes<fence.quotes){fence=undefined;from=line;}
    const char=text[at],start=at;
    if(char==='`'||char==='~'){
      while(at<end&&text[at]===char)at++;
      const length=at-start;
      if(fence){
        if(quotes===fence.quotes&&char===fence.char&&length>=fence.length&&/^[ \t]*$/.test(text.slice(at,end))){fence=undefined;from=next;}
      }else if(length>=3&&(char==='~'||!text.slice(at,end).includes('`'))){
        if(line>from)yield{start:from,end:line};
        fence={char,length,quotes};
      }
    }
    line=next;
  }
  if(!fence&&from<text.length)yield{start:from,end:text.length};
}

const beforeWord=(text:string,at:number)=>/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0,at-2),at));
const afterWord=(text:string,at:number)=>/^[\p{L}\p{N}_]/u.test(text.slice(at,at+2));
const quoteEnd:Record<string,string>={'"':'"',"'":"'",'“':'”','‘':'’','「':'」','『':'』'};
const escapable=(char:string|undefined)=>char==='"'||char==="'"||char==='`'||char==='\\';


export function* markdownInline(text:string,{start,end}:Range,quotes=false):Iterable<Inline>{
  const marks=new Map<string|number,{positions:number[];next:number}>();
  const record=(key:string|number,index:number)=>{const list=marks.get(key);if(list)list.positions.push(index);else marks.set(key,{positions:[index],next:0});};
  const nextMark=(key:string|number,after:number)=>{
    const list=marks.get(key);if(!list)return;
    while(list.next<list.positions.length&&list.positions[list.next]!<=after)list.next++;
    return list.positions[list.next];
  };
  for(let at=start;at<end;){
    const char=text[at]!;
    if(char==='`'){
      const first=at++;while(at<end&&text[at]==='`')at++;

      record(at-first,first);continue;
    }
    at++;
  }
  if(quotes){

    for(let at=start;at<end;){
      const char=text[at]!;
      if(char==='\\'&&escapable(text[at+1])){at+=2;continue;}
      if(char==='`'){
        const first=at++;while(at<end&&text[at]==='`')at++;
        const length=at-first,close=nextMark(length,first);
        if(close!==undefined)at=close+length;
        continue;
      }
      if(char==='"'||char==='”'||char==='」'||char==='』'||(char==="'"||char==='’')&&!afterWord(text,at+1))record(char,at);
      at++;
    }
    for(const list of marks.values())list.next=0;
  }
  for(let at=start;at<end;){
    const char=text[at]!;
    if(char==='\\'&&escapable(text[at+1])){at+=2;continue;}
    if(char==='`'){
      const first=at++;while(at<end&&text[at]==='`')at++;
      const length=at-first,close=nextMark(length,first);
      if(close!==undefined){yield{kind:'code',start:first,end:close+length,contentStart:at,contentEnd:close};at=close+length;}
      continue;
    }
    if(quotes&&(char!=="'"&&char!=='‘'||!beforeWord(text,at))){
      const closer=quoteEnd[char];
      if(closer){const close=nextMark(closer,at);if(close!==undefined){yield{kind:'quote',start:at,end:close+1,contentStart:at+1,contentEnd:close};at=close+1;continue;}}
    }
    at++;
  }
}
