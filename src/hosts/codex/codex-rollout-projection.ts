export interface RolloutProjection {
  type?:string;payloadType?:string;role?:string;turnId?:string;clientAuthored?:boolean;compactionOutput?:boolean;
}
type Field=keyof RolloutProjection;
type Position='root'|'payload'|'native'|'metadata'|'other';
type State='first'|'key'|'colon'|'value'|'next';
interface Container {object:boolean;state:State;position:Position;key?:string}
interface Token {kind:'key'|'string'|'primitive';field?:Field;text:string;overflow?:boolean;escape?:boolean;unicode?:number}

const fields:Partial<Record<Position,Record<string,Field>>>={
  root:{type:'type'},payload:{type:'payloadType',role:'role'},native:{turn_id:'turnId'},
  metadata:{client_authored:'clientAuthored',compaction_output:'compactionOutput'},
};
const nextPosition=(parent:Position,key?:string):Position=>
  parent==='root'&&key==='payload'?'payload':parent==='root'&&key==='metadata'?'metadata':
    parent==='payload'&&key==='internal_chat_message_metadata_passthrough'?'native':'other';
const space=(char:string)=>char===' '||char==='\t'||char==='\r'||char==='\n';
const hex=(char:string)=>/^[0-9a-f]$/i.test(char);
const primitive=/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const stringControl=/["\\\x00-\x1f]/g;


export class RolloutProjectionReader {
  private stack:Container[]=[];
  private token?:Token;
  private result:RolloutProjection={};
  private seen=new Set<string>();
  private done=false;
  private invalid=false;

  push(bytes:Buffer):void{
    if(this.invalid)return;

    this.consume(bytes.toString('latin1'));
  }
  clone():RolloutProjectionReader{
    const copy=new RolloutProjectionReader();
    copy.stack=this.stack.map(container=>({...container}));
    copy.token=this.token&&{...this.token};
    copy.result={...this.result};
    copy.seen=new Set(this.seen);
    copy.done=this.done;copy.invalid=this.invalid;
    return copy;
  }
  finish():RolloutProjection|undefined{
    if(!this.invalid&&this.done&&!this.token&&!this.stack.length)return this.result;
  }

  private save(token:Token,char:string):void{
    if(token.kind==='string'&&!token.field||token.overflow)return;
    if(token.text.length===256){token.overflow=true;return;}
    token.text+=char;
  }
  private closeToken(token:Token):void{
    this.token=undefined;
    const parent=this.stack.at(-1)!;
    if(token.kind==='primitive'&&(token.overflow||!primitive.test(token.text))){this.invalid=true;return;}
    if(token.kind==='key'){
      parent.key=token.overflow?undefined:JSON.parse('"'+Buffer.from(token.text,'latin1').toString('utf8')+'"');
      parent.state='colon';
      return;
    }
    const field=token.field;
    if(!field)return;
    if(token.overflow){this.invalid=true;return;}
    const value=JSON.parse(token.kind==='string'?'"'+Buffer.from(token.text,'latin1').toString('utf8')+'"':token.text);
    if(field==='clientAuthored'||field==='compactionOutput'){
      if(typeof value!=='boolean'){this.invalid=true;return;}
      this.result[field]=value;
    }else if(typeof value==='string'&&value)this.result[field]=value;
    else this.invalid=true;
  }
  private consume(text:string):void{
    for(let index=0;index<text.length&&!this.invalid;index++){
      const char=text[index]!,token=this.token;
      if(token){
        if(token.kind==='primitive'){
          if(!space(char)&&char!==','&&char!==']'&&char!=='}'){this.save(token,char);continue;}
          this.closeToken(token);
          if(this.invalid)return;
          index--;
          continue;
        }
        if(token.kind==='string'&&!token.field&&!token.escape&&!token.unicode){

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
        if(char==='"'){this.closeToken(token);continue;}
        if(char.charCodeAt(0)<32){this.invalid=true;return;}
        if(char==='\\')token.escape=true;
        this.save(token,char);continue;
      }
      if(space(char))continue;
      const parent=this.stack.at(-1);
      if(!parent){
        if(this.done||char!=='{'){this.invalid=true;return;}
        this.stack.push({object:true,state:'first',position:'root'});continue;
      }
      if(parent.state==='colon'){
        if(char!==':'){this.invalid=true;return;}
        parent.state='value';continue;
      }
      if(char===(parent.object?'}':']')&&(parent.state==='first'||parent.state==='next')){
        this.stack.pop();if(!this.stack.length)this.done=true;continue;
      }
      if(parent.state==='next'){
        if(char!==','){this.invalid=true;return;}
        parent.state=parent.object?'key':'value';continue;
      }
      if(parent.object&&(parent.state==='first'||parent.state==='key')){
        if(char!=='"'){this.invalid=true;return;}
        this.token={kind:'key',text:''};continue;
      }
      const table=fields[parent.position];
      const field=table&&parent.key&&Object.hasOwn(table,parent.key)?table[parent.key]:undefined;
      const position=nextPosition(parent.position,parent.key);
      const descriptor=field??(position==='other'?undefined:position);
      parent.state='next';
      if(descriptor){if(this.seen.has(descriptor)){this.invalid=true;return;}this.seen.add(descriptor);}
      if(char==='{'||char==='['){
        if(field||position!=='other'&&char!=='{'||this.stack.length===64){this.invalid=true;return;}
        this.stack.push({object:char==='{',state:'first',position});continue;
      }
      if(position!=='other'){this.invalid=true;return;}
      if(char==='"')this.token={kind:'string',field,text:''};
      else if('-0123456789tfn'.includes(char))this.token={kind:'primitive',field,text:char};
      else this.invalid=true;
    }
  }
}
