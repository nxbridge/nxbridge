export interface RolloutProjection {
  type?:string;payloadType?:string;role?:string;turnId?:string;clientAuthored?:boolean;compactionOutput?:boolean;
  eventThreadId?:string|null;eventTurnId?:string|null;
}
type Field=keyof RolloutProjection;
enum Position { Other, Root, Payload, Native, Metadata }
enum State { ObjectFirst, Key, Colon, ObjectValue, ObjectNext, ArrayFirst, ArrayValue, ArrayNext }
enum NumberState { Sign, Zero, Integer, Dot, Fraction, Exponent, ExponentSign, ExponentDigits }
interface StringToken {kind:'key'|'string';field?:Field;text?:string;escape?:boolean;unicode?:number}
interface LiteralToken {kind:'literal';field?:'clientAuthored'|'compactionOutput';word:string;index:number}
interface NumberToken {kind:'number';state:NumberState}
type Token=StringToken|LiteralToken|NumberToken;

const fields:Partial<Record<Position,Record<string,Field>>>={
  [Position.Root]:{type:'type'},[Position.Payload]:{type:'payloadType',role:'role',thread_id:'eventThreadId',turn_id:'eventTurnId'},[Position.Native]:{turn_id:'turnId'},
  [Position.Metadata]:{client_authored:'clientAuthored',compaction_output:'compactionOutput'},
};
const nextPosition=(parent:Position,key?:string):Position=>
  parent===Position.Root&&key==='payload'?Position.Payload:parent===Position.Root&&key==='metadata'?Position.Metadata:
    parent===Position.Payload&&key==='internal_chat_message_metadata_passthrough'?Position.Native:Position.Other;
const space=(char:string)=>char===' '||char==='\t'||char==='\r'||char==='\n';
const hex=(char:string)=>/^[0-9a-f]$/i.test(char);
const digit=(char:string)=>char>='0'&&char<='9';
const exponent=(char:string)=>char==='e'||char==='E';
const eventScopeField=(field:Field|undefined):field is 'eventThreadId'|'eventTurnId'=>field==='eventThreadId'||field==='eventTurnId';
const stringControl=/["\\\x00-\x1f]/g;
const nonDigit=/[^0-9]/g;

const MAX_DEPTH=256*1024,STATE_MASK=7,POSITION_SHIFT=3;

function numberState(state:NumberState,char:string):NumberState|undefined{
  switch(state){
    case NumberState.Sign:return char==='0'?NumberState.Zero:digit(char)?NumberState.Integer:undefined;
    case NumberState.Zero:return char==='.'?NumberState.Dot:exponent(char)?NumberState.Exponent:undefined;
    case NumberState.Integer:return digit(char)?state:char==='.'?NumberState.Dot:exponent(char)?NumberState.Exponent:undefined;
    case NumberState.Dot:return digit(char)?NumberState.Fraction:undefined;
    case NumberState.Fraction:return digit(char)?state:exponent(char)?NumberState.Exponent:undefined;
    case NumberState.Exponent:return char==='+'||char==='-'?NumberState.ExponentSign:digit(char)?NumberState.ExponentDigits:undefined;
    case NumberState.ExponentSign:return digit(char)?NumberState.ExponentDigits:undefined;
    case NumberState.ExponentDigits:return digit(char)?state:undefined;
  }
}


export class RolloutProjectionReader {
  private stack=new Uint8Array(64);
  private depth=0;
  private key?:string;
  private token?:Token;
  private result:RolloutProjection={};
  private seen=new Set<Field|Position>();
  private done=false;
  private invalid=false;

  push(bytes:Buffer):void{
    if(this.invalid)return;

    this.consume(bytes.toString('latin1'));
  }
  clone():RolloutProjectionReader{
    const copy=new RolloutProjectionReader();
    copy.stack=this.stack.slice();copy.depth=this.depth;copy.key=this.key;
    copy.token=this.token&&{...this.token};
    copy.result={...this.result};
    copy.seen=new Set(this.seen);
    copy.done=this.done;copy.invalid=this.invalid;
    return copy;
  }
  finish():RolloutProjection|undefined{
    if(!this.invalid&&this.done&&!this.token&&!this.depth)return this.result;
  }

  private pushContainer(position:Position,state:State):void{
    if(this.depth===this.stack.length){
      if(this.depth===MAX_DEPTH){this.invalid=true;return;}
      const stack=new Uint8Array(this.depth*2);stack.set(this.stack);this.stack=stack;
    }
    this.stack[this.depth++]=(position<<POSITION_SHIFT)|state;
  }
  private state(next:State):void{
    this.stack[this.depth-1]=(this.stack[this.depth-1]!&~STATE_MASK)|next;
  }
  private save(token:StringToken,char:string):void{
    if(token.text===undefined)return;
    if(token.text.length<256)token.text+=char;
    else if(token.kind==='key'||eventScopeField(token.field))token.text=undefined;
    else this.invalid=true;
  }
  private closeString(token:StringToken):void{
    this.token=undefined;
    const value=token.text===undefined?undefined:JSON.parse('"'+Buffer.from(token.text,'latin1').toString('utf8')+'"') as string;
    if(token.kind==='key'){
      this.key=value;
      this.state(State.Colon);
    }else if(token.field){
      if(value&&token.field!=='clientAuthored'&&token.field!=='compactionOutput')this.result[token.field]=value;
      else if(!eventScopeField(token.field))this.invalid=true;
    }
  }
  private consume(text:string):void{
    for(let index=0;index<text.length&&!this.invalid;index++){
      const char=text[index]!,token=this.token;
      if(token){
        if(token.kind==='literal'){
          if(char!==token.word[token.index++]){this.invalid=true;return;}
          if(token.index===token.word.length){
            if(token.field)this.result[token.field]=token.word==='true';
            this.token=undefined;
          }
          continue;
        }
        if(token.kind==='number'){
          const running=token.state===NumberState.Integer||token.state===NumberState.Fraction||token.state===NumberState.ExponentDigits;
          if(running&&digit(char)){
            nonDigit.lastIndex=index;
            const stop=nonDigit.exec(text);
            if(!stop)return;
            index=stop.index-1;continue;
          }
          const next=numberState(token.state,char);
          if(next!==undefined){token.state=next;continue;}
          if(!(running||token.state===NumberState.Zero)||!space(char)&&char!==','&&char!==']'&&char!=='}'){this.invalid=true;return;}
          this.token=undefined;index--;continue;
        }
        if(token.text===undefined&&!token.escape&&!token.unicode){

          stringControl.lastIndex=index;
          const control=stringControl.exec(text);
          if(!control)return;
          if(control.index!==index){index=control.index-1;continue;}
        }
        if(token.unicode){
          if(!hex(char)){this.invalid=true;return;}
          token.unicode--;this.save(token,char);continue;
        }
        if(token.escape){
          if(!'"\\/bfnrtu'.includes(char)){this.invalid=true;return;}
          token.escape=false;
          if(char==='u')token.unicode=4;
          this.save(token,char);continue;
        }
        if(char==='"'){this.closeString(token);continue;}
        if(char.charCodeAt(0)<32){this.invalid=true;return;}
        if(char==='\\')token.escape=true;
        this.save(token,char);continue;
      }
      if(space(char))continue;
      if(!this.depth){
        if(this.done||char!=='{'){this.invalid=true;return;}
        this.pushContainer(Position.Root,State.ObjectFirst);continue;
      }
      const parent=this.stack[this.depth-1]!,state=parent&STATE_MASK,position=(parent>>POSITION_SHIFT) as Position,object=state<=State.ObjectNext;
      if(state===State.Colon){
        if(char!==':'){this.invalid=true;return;}
        this.state(State.ObjectValue);continue;
      }
      if(char===(object?'}':']')&&(state===State.ObjectFirst||state===State.ArrayFirst||state===State.ObjectNext||state===State.ArrayNext)){
        if(!--this.depth)this.done=true;
        continue;
      }
      if(state===State.ObjectNext||state===State.ArrayNext){
        if(char!==','){this.invalid=true;return;}
        this.state(object?State.Key:State.ArrayValue);continue;
      }
      if(state===State.ObjectFirst||state===State.Key){
        if(char!=='"'){this.invalid=true;return;}
        this.token={kind:'key',text:position===Position.Other?undefined:''};continue;
      }
      const table=fields[position],key=this.key;
      const found=table&&key&&Object.hasOwn(table,key)?table[key]:undefined;
      const field=eventScopeField(found)&&char!=='"'?undefined:found;
      const childPosition=nextPosition(position,key);
      const descriptor=found??(childPosition===Position.Other?undefined:childPosition);
      this.key=undefined;
      this.state(object?State.ObjectNext:State.ArrayNext);
      if(descriptor!==undefined){if(this.seen.has(descriptor)){this.invalid=true;return;}this.seen.add(descriptor);}
      if(eventScopeField(found))this.result[found]=null;
      if(char==='{'||char==='['){
        if(field||childPosition!==Position.Other&&char!=='{'){this.invalid=true;return;}
        this.pushContainer(childPosition,char==='{'?State.ObjectFirst:State.ArrayFirst);continue;
      }
      if(childPosition!==Position.Other){this.invalid=true;return;}
      if(field==='clientAuthored'||field==='compactionOutput'){
        if(char!=='t'&&char!=='f'){this.invalid=true;return;}
        this.token={kind:'literal',field,word:char==='t'?'true':'false',index:1};
      }else if(char==='"')this.token={kind:'string',field,text:field?'':undefined};
      else if(field)this.invalid=true;
      else if(char==='t'||char==='f'||char==='n')this.token={kind:'literal',word:char==='t'?'true':char==='f'?'false':'null',index:1};
      else if(char==='-'||digit(char))this.token={kind:'number',state:char==='-'?NumberState.Sign:char==='0'?NumberState.Zero:NumberState.Integer};
      else this.invalid=true;
    }
  }
}
