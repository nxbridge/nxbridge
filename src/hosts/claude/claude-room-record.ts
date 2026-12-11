import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';

enum Pos { Skip, Root, Message, Content, Block, BlockContent, Nested, Origin, Attachment, AttachmentOrigin, Rendered, RenderedBlock, Tail,
  Type, SessionId, Sidechain, Uuid, SourceTool, RenderedRole, Operation, DeliveryId, Reason, CommandUuid, RemovalContent,
  Hash, QuerySource, RequestId, Role, BlockType, BlockText, NestedType, NestedText, OriginKind, OriginId,
  AttachmentType, CommandMode, Meta, AttachmentDelivery, AttachmentSource, Prompt, AttachmentOriginKind, AttachmentOriginId, RenderedText, TailHash }

const fields:Partial<Record<Pos,Record<string,Pos>>>={
  [Pos.Root]:{type:Pos.Type,sessionId:Pos.SessionId,isSidechain:Pos.Sidechain,uuid:Pos.Uuid,sourceToolAssistantUUID:Pos.SourceTool,
    renderedRole:Pos.RenderedRole,operation:Pos.Operation,deliveryId:Pos.DeliveryId,reason:Pos.Reason,commandUuid:Pos.CommandUuid,
    content:Pos.RemovalContent,hash:Pos.Hash,querySource:Pos.QuerySource,id:Pos.RequestId,message:Pos.Message,origin:Pos.Origin,
    attachment:Pos.Attachment,rendered:Pos.Rendered,tail:Pos.Tail},
  [Pos.Message]:{role:Pos.Role,content:Pos.Content},[Pos.Block]:{type:Pos.BlockType,text:Pos.BlockText,content:Pos.BlockContent},
  [Pos.Nested]:{type:Pos.NestedType,text:Pos.NestedText},[Pos.Origin]:{kind:Pos.OriginKind,msg_id:Pos.OriginId},
  [Pos.Attachment]:{type:Pos.AttachmentType,commandMode:Pos.CommandMode,isMeta:Pos.Meta,delivery_id:Pos.AttachmentDelivery,
    source_uuid:Pos.AttachmentSource,prompt:Pos.Prompt,origin:Pos.AttachmentOrigin},
  [Pos.AttachmentOrigin]:{kind:Pos.AttachmentOriginKind,msg_id:Pos.AttachmentOriginId},[Pos.RenderedBlock]:{content:Pos.RenderedText},
};
const elements:Partial<Record<Pos,Pos>>={
  [Pos.Content]:Pos.Block,[Pos.BlockContent]:Pos.Nested,[Pos.Rendered]:Pos.RenderedBlock,[Pos.Tail]:Pos.TailHash,
};
const rootNames:Partial<Record<Pos,string>>=Object.fromEntries(Object.entries(fields[Pos.Root]!).map(([key,position])=>[position,key]));
const attachmentNames:Partial<Record<Pos,string>>=Object.fromEntries(Object.entries(fields[Pos.Attachment]!).map(([key,position])=>[position,key]));


const MAX_WIRE_TEXT=1024*1024;

class ReceiptString {
  private decoder=new TextDecoder('utf-8',{ignoreBOM:true});
  private value='';
  private trimmed='';
  private overflow=false;
  constructor(private limit:number,private suffix:boolean){}
  push(raw:string):void{
    if(this.overflow&&!this.suffix)return;
    const decoded=raw.startsWith('\\')?this.decoder.decode()+decodeJsonText(raw):this.decoder.decode(Buffer.from(raw,'latin1'),{stream:true});
    if(this.suffix){
      const combined=this.value+decoded;
      if(decoded.trimEnd()){
        const meaningful=combined.trimEnd();

        this.trimmed=(this.overflow||meaningful.length>this.limit?'\0':'')+meaningful.slice(-this.limit);
      }
      this.overflow ||= combined.length>this.limit;
      this.value=combined.slice(-this.limit);
    }else if(this.value.length+decoded.length<=this.limit)this.value+=decoded;
    else{this.overflow=true;this.value='';}
  }
  finish():string|undefined{
    this.decoder.decode();
    return this.suffix?this.trimmed:this.overflow?undefined:this.value;
  }
}

export interface ProjectedClaudeRoomRow {
  row:Record<string,any>;
  sampled:Set<string>;
  direct?:string;
  toolResult:boolean;
}
type Sample=(text:string,tool:boolean,hashes:Set<string>)=>void;


export class ClaudeRoomRecordProjection implements JsonProjection {
  private reader=new JsonObjectProjection(this);
  private row:Record<string,any>={};
  private markers=new Map<Pos,string>();
  private seen=new Set<Pos>();
  private string?:ReceiptString;
  private invalid=false;
  private blockType?:string;
  private blockText?:string;
  private nestedType?:string;
  private nestedText?:string;
  private blocks=0;
  private toolBlocks=0;
  private renderedCount=0;
  private blockHits=new Set<string>();
  private sampled=new Set<string>();
  private direct?:string='';
  private directBlocks=0;

  constructor(private tailLimit:number,private wantedBlob:(hash:string)=>boolean,private sample:Sample){}
  push(bytes:Buffer):void{this.reader.push(bytes);}
  finish():ProjectedClaudeRoomRow|undefined{
    if(!this.reader.finish()||this.invalid)return;
    return{row:this.row,sampled:this.sampled,direct:this.direct,
      toolResult:this.toolBlocks>0&&(this.toolBlocks===this.blocks||typeof this.row.sourceToolAssistantUUID==='string'&&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(this.row.sourceToolAssistantUUID))};
  }
  field(parent:Pos,key:string|undefined):Pos{
    if(key===undefined)return this.markers.get(parent)==='['?elements[parent]??Pos.Skip:Pos.Skip;
    const table=fields[parent];return table&&Object.hasOwn(table,key)?table[key]!:Pos.Skip;
  }
  start(position:Pos,marker:string):boolean{
    this.markers.set(position,marker);
    if(position===Pos.Block){
      this.blocks++;this.blockType=this.blockText=undefined;this.blockHits.clear();
      for(const local of [Pos.BlockType,Pos.BlockText,Pos.BlockContent])this.seen.delete(local);
      return false;
    }
    if(position===Pos.Nested){
      this.nestedType=this.nestedText=undefined;this.seen.delete(Pos.NestedType);this.seen.delete(Pos.NestedText);return false;
    }
    if(position===Pos.RenderedBlock){this.renderedCount++;this.seen.delete(Pos.RenderedText);return false;}
    if(position!==Pos.TailHash){this.invalid ||= this.seen.has(position);this.seen.add(position);}
    if(position===Pos.Message||position===Pos.Origin||position===Pos.Attachment){if(marker==='{')this.row[rootNames[position]!]={};return false;}
    if(position===Pos.AttachmentOrigin){if(marker==='{')this.row.attachment.origin={};return false;}
    if(position===Pos.Rendered||position===Pos.Tail){if(marker==='[')this.row[rootNames[position]!]=[];return false;}
    if(position===Pos.Sidechain||position===Pos.Meta)return marker==='t'||marker==='f';
    if(marker!=='"')return false;
    const suffix=position===Pos.BlockContent||position===Pos.NestedText;
    if(suffix&&!this.tailLimit)return false;
    const wire=[Pos.Content,Pos.BlockText,Pos.Prompt,Pos.RemovalContent,Pos.RenderedText].includes(position);
    this.string=new ReceiptString(suffix?this.tailLimit:wire?MAX_WIRE_TEXT:256,suffix);return true;
  }
  text(_position:Pos,raw:string):void{this.string?.push(raw);}
  end(position:Pos,literal?:string):void{
    const marker=this.markers.get(position);
    if(position===Pos.Block){
      if(this.blockType==='tool_result'){this.toolBlocks++;for(const hash of this.blockHits)this.sampled.add(hash);}
      if(this.blockType==='text')this.directText(this.blockText);
      return;
    }
    if(position===Pos.Nested){
      if(this.nestedType==='text'&&this.nestedText!==undefined)this.sample(this.nestedText,true,this.blockHits);
      return;
    }
    if(position===Pos.Rendered){if(this.renderedCount!==1)this.row.rendered=undefined;return;}
    if(position===Pos.Sidechain){this.row.isSidechain=literal==='true'?true:literal==='false'?false:undefined;return;}
    if(position===Pos.Meta){this.row.attachment.isMeta=literal==='true';return;}
    if(marker!=='"')return;
    const value=this.string?.finish();this.string=undefined;
    if(position===Pos.Content){this.direct=value;if(value!==undefined)this.sample(value,false,this.sampled);}
    else if(position===Pos.BlockType)this.blockType=value;
    else if(position===Pos.BlockText)this.blockText=value;
    else if(position===Pos.BlockContent){if(value!==undefined)this.sample(value,true,this.blockHits);}
    else if(position===Pos.NestedType)this.nestedType=value;
    else if(position===Pos.NestedText)this.nestedText=value;
    else if(position===Pos.RenderedText){if(this.renderedCount===1)this.row.rendered?.push({content:value});}
    else if(position===Pos.TailHash){if(value&&this.wantedBlob(value)&&!this.row.tail?.includes(value))this.row.tail?.push(value);}
    else if(position===Pos.Role)this.row.message.role=value;
    else if(position===Pos.OriginKind||position===Pos.OriginId)this.row.origin[position===Pos.OriginKind?'kind':'msg_id']=value;
    else if(position===Pos.AttachmentOriginKind||position===Pos.AttachmentOriginId)this.row.attachment.origin[position===Pos.AttachmentOriginKind?'kind':'msg_id']=value;
    else if(attachmentNames[position])this.row.attachment[attachmentNames[position]!]=value;
    else if(rootNames[position])this.row[rootNames[position]!]=value;
  }
  private directText(value:string|undefined):void{
    if(value!==undefined)this.sample(value,false,this.sampled);
    if(this.direct===undefined||value===undefined||this.direct.length+value.length+1>MAX_WIRE_TEXT){this.direct=undefined;return;}
    this.direct+=(this.directBlocks++?'\n':'')+value;
  }
}
