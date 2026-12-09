import {BridgeError} from './errors.js';

export type MessageContent = {kind:'text';text:string}|{kind:'attachment_ref';ref:string};


export function legacyMessageText(content:string|MessageContent):string{
  if(typeof content==='string')return content;
  if(content.kind==='text')return content.text;
  throw new BridgeError('content_unsupported','目前只能发送文字消息，不接受附件引用。');
}

export function validateMessageText(text:string,allowEmpty=false):void{
  if(!allowEmpty&&!text.trim()||Buffer.byteLength(text)>256*1024)throw new BridgeError('invalid_message','消息不能为空，且不能超过 256 KiB；长内容请使用摘要和文件引用。');
}
