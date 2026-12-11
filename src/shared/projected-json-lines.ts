import {isUtf8} from 'node:buffer';

interface Projection<T> {push(bytes:Buffer):void;finish():T|undefined}
export type ProjectedJsonLine<T>={kind:'row';row:Record<string,any>}|{kind:'projection';row:T}|{kind:'empty'|'invalid'};
type Accept<T>=(line:ProjectedJsonLine<T>,end:number)=>void|false;


export class ProjectedJsonLines<T> {
  private parts:Buffer[]=[];
  private length=0;
  private large?:{projection:Projection<T>;decoder:TextDecoder;invalid:boolean;nonblank:boolean};
  constructor(private limit:number,private project:()=>Projection<T>,private skippingPrefix=false,private offset=0,
    private relevant?:((bytes:Buffer)=>boolean)){}

  get partial():boolean{return this.length>0||this.skippingPrefix;}

  push(bytes:Buffer,accept:Accept<T>):boolean{
    const base=this.offset;this.offset+=bytes.length;
    for(let start=0;start<bytes.length;){
      const end=bytes.indexOf(10,start);
      if(end<0){this.add(bytes.subarray(start));break;}
      if(!this.skippingPrefix){
        if(!this.length&&end-start<=this.limit){
          if(accept(this.short(bytes.subarray(start,end)),base+end+1)===false)return false;
        }else{
          this.add(bytes.subarray(start,end));
          if(this.finish(accept,base+end+1)===false)return false;
        }
      }
      this.skippingPrefix=false;
      start=end+1;
    }
    return true;
  }

  finish(accept:Accept<T>,end=this.offset):void|false{
    let line:ProjectedJsonLine<T>;
    if(this.large){
      const {projection,decoder,nonblank}=this.large;
      let {invalid}=this.large;
      let row:T|undefined;
      if(!invalid)try{decoder.decode();row=projection.finish();}catch{invalid=true;}
      line=row!==undefined?{kind:'projection',row}:!invalid&&!nonblank?{kind:'empty'}:{kind:'invalid'};
    }else line=this.short(Buffer.concat(this.parts,this.length));
    this.parts=[];this.length=0;this.large=undefined;
    return accept(line,end);
  }

  private short(bytes:Buffer):ProjectedJsonLine<T>{
    if(this.relevant&&!this.relevant(bytes))return{kind:'empty'};
    if(!isUtf8(bytes))return{kind:'invalid'};
    const text=bytes.toString('utf8');
    if(!text.trim())return{kind:'empty'};
    try{
      const row=JSON.parse(text);
      if(row&&typeof row==='object'&&!Array.isArray(row))return{kind:'row',row};
    }catch{              }
    return{kind:'invalid'};
  }

  private add(bytes:Buffer):void{
    if(!bytes.length||this.skippingPrefix)return;
    this.length+=bytes.length;
    if(!this.large){
      if(this.length<=this.limit){this.parts.push(Buffer.from(bytes));return;}
      this.large={projection:this.project(),decoder:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}),invalid:false,nonblank:false};
      for(const part of this.parts)this.feedLarge(part);
      this.parts=[];
    }
    this.feedLarge(bytes);
  }

  private feedLarge(bytes:Buffer):void{
    const large=this.large!;
    if(large.invalid)return;
    try{
      const text=large.decoder.decode(bytes,{stream:true});
      large.nonblank ||= /[^\t\r ]/.test(text);
    }catch{large.invalid=true;return;}
    large.projection.push(bytes);
  }
}
