enum State { ObjectFirst, Key, Colon, ObjectValue, ObjectNext, ArrayFirst, ArrayValue, ArrayNext }
enum NumberState { Sign, Zero, Integer, Dot, Fraction, Exponent, ExponentSign, ExponentDigits }
interface StringToken {kind:'key'|'string';position:number;text?:string;escape?:string;unicode?:number;capture?:boolean}
interface LiteralToken {kind:'literal';position:number;word:string;index:number;capture:boolean}
interface NumberToken {kind:'number';position:number;state:NumberState;text?:string}
type Token=StringToken|LiteralToken|NumberToken;

export interface JsonProjection {
  field(parent:number,key:string|undefined):number;
  start(position:number,marker:string):boolean;
  text(position:number,raw:string):void;
  end(position:number,value?:string):void;
}

const space=(char:string)=>char===' '||char==='\t'||char==='\r'||char==='\n';
const hex=(char:string)=>/^[0-9a-f]$/i.test(char);
const digit=(char:string)=>char>='0'&&char<='9';
const exponent=(char:string)=>char==='e'||char==='E';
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


export class JsonObjectProjection {
  private stack=new Uint16Array(64);
  private depth=0;
  private key?:string;
  private token?:Token;
  private done=false;
  private invalid=false;

  constructor(private output:JsonProjection){}

  clone(output:JsonProjection):JsonObjectProjection{
    const copy=new JsonObjectProjection(output);
    copy.stack=this.stack.slice();copy.depth=this.depth;copy.key=this.key;
    copy.token=this.token&&{...this.token};copy.done=this.done;copy.invalid=this.invalid;return copy;
  }

  finish():boolean{return !this.invalid&&this.done&&!this.token&&!this.depth;}

  private pushContainer(position:number,state:State):void{
    if(this.depth===this.stack.length){
      if(this.depth===MAX_DEPTH){this.invalid=true;return;}
      const stack=new Uint16Array(this.depth*2);stack.set(this.stack);this.stack=stack;
    }
    this.stack[this.depth++]=(position<<POSITION_SHIFT)|state;
  }

  private state(next:State):void{
    this.stack[this.depth-1]=(this.stack[this.depth-1]!&~STATE_MASK)|next;
  }

  private stringPart(token:StringToken,raw:string):void{
    if(token.kind==='string'){
      if(token.capture)this.output.text(token.position,raw);
    }else if(token.text!==undefined){
      token.text=token.text.length+raw.length<=256?token.text+raw:undefined;
    }
  }

  private closeString(token:StringToken):void{
    this.token=undefined;
    if(token.kind==='key'){
      this.key=token.text===undefined?undefined:decodeJsonText(token.text);
      this.state(State.Colon);
    }else if(token.position)this.output.end(token.position);
  }

  push(bytes:Buffer):void{
    if(this.invalid)return;

    const text=bytes.toString('latin1');
    for(let index=0;index<text.length&&!this.invalid;index++){
      const char=text[index]!,token=this.token;
      if(token){
        if(token.kind==='literal'){
          if(char!==token.word[token.index++]){this.invalid=true;return;}
          if(token.index===token.word.length){
            if(token.position)this.output.end(token.position,token.capture?token.word:undefined);
            this.token=undefined;
          }
          continue;
        }
        if(token.kind==='number'){
          const running=token.state===NumberState.Integer||token.state===NumberState.Fraction||token.state===NumberState.ExponentDigits;
          if(running&&digit(char)){
            nonDigit.lastIndex=index;
            const stop=nonDigit.exec(text)?.index??text.length;
            if(token.text!==undefined)token.text=token.text.length+stop-index<=64?token.text+text.slice(index,stop):undefined;
            index=stop-1;continue;
          }
          const next=numberState(token.state,char);
          if(next!==undefined){
            token.state=next;
            if(token.text!==undefined)token.text=token.text.length<64?token.text+char:undefined;
            continue;
          }
          if(!(running||token.state===NumberState.Zero)||!space(char)&&char!==','&&char!==']'&&char!=='}'){this.invalid=true;return;}
          if(token.position)this.output.end(token.position,token.text);
          this.token=undefined;index--;continue;
        }
        if(token.unicode){
          if(!hex(char)){this.invalid=true;return;}
          token.escape+=char;
          if(!--token.unicode){this.stringPart(token,token.escape!);token.escape=undefined;}
          continue;
        }
        if(token.escape){
          if(!'"\\/bfnrtu'.includes(char)){this.invalid=true;return;}
          token.escape+=char;
          if(char==='u')token.unicode=4;
          else{this.stringPart(token,token.escape);token.escape=undefined;}
          continue;
        }
        if(char==='"'){this.closeString(token);continue;}
        if(char.charCodeAt(0)<32){this.invalid=true;return;}
        if(char==='\\'){token.escape=char;continue;}
        stringControl.lastIndex=index+1;
        const end=stringControl.exec(text)?.index??text.length;
        if(token.capture||token.text!==undefined)this.stringPart(token,text.slice(index,end));
        index=end-1;continue;
      }
      if(space(char))continue;
      if(!this.depth){
        if(this.done||char!=='{'){this.invalid=true;return;}
        this.pushContainer(1,State.ObjectFirst);continue;
      }
      const parent=this.stack[this.depth-1]!,state=parent&STATE_MASK,position=parent>>POSITION_SHIFT,object=state<=State.ObjectNext;
      if(state===State.Colon){
        if(char!==':'){this.invalid=true;return;}
        this.state(State.ObjectValue);continue;
      }
      if(char===(object?'}':']')&&(state===State.ObjectFirst||state===State.ArrayFirst||state===State.ObjectNext||state===State.ArrayNext)){
        if(position>1)this.output.end(position);
        if(!--this.depth)this.done=true;
        continue;
      }
      if(state===State.ObjectNext||state===State.ArrayNext){
        if(char!==','){this.invalid=true;return;}
        this.state(object?State.Key:State.ArrayValue);continue;
      }
      if(state===State.ObjectFirst||state===State.Key){
        if(char!=='"'){this.invalid=true;return;}
        this.token={kind:'key',position,text:position?'':undefined};continue;
      }
      const child=position?this.output.field(position,this.key):0;
      this.key=undefined;
      this.state(object?State.ObjectNext:State.ArrayNext);
      const capture=child?this.output.start(child,char):false;
      if(char==='{'||char==='[')this.pushContainer(child,char==='{'?State.ObjectFirst:State.ArrayFirst);
      else if(char==='"')this.token={kind:'string',position:child,capture};
      else if(char==='t'||char==='f'||char==='n')this.token={kind:'literal',position:child,capture,word:char==='t'?'true':char==='f'?'false':'null',index:1};
      else if(char==='-'||digit(char))this.token={kind:'number',position:child,text:capture?char:undefined,state:char==='-'?NumberState.Sign:char==='0'?NumberState.Zero:NumberState.Integer};
      else this.invalid=true;
    }
  }
}

export const decodeJsonText=(raw:string):string=>JSON.parse('"'+Buffer.from(raw,'latin1').toString('utf8')+'"');
