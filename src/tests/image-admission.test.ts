import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeJpeg} from '@jimp/jpeg-js';
import {ColorType, decode, encode} from '@jimp/pngjs';
import {IMAGE_CODEX_MCP_LIMIT, IMAGE_LEGACY_MCP_LIMIT, IMAGE_LIMITS, IMAGE_MCP_HINT_BYTES, IMAGE_ROUTE_LIMITS, type ImageRenderInput, type ImageWireBlock} from '../media/contracts.js';
import {codexPickupInjection} from '../hosts/codex/codex-native-rpc.js';
import type {CodexFunctionOutput} from '../hosts/host-contract.js';
import type {Endpoint,Peer} from '../types.js';
import {imagePreview} from '../media/image-decoder.js';
import {renderImages} from '../media/render.js';
import {BridgeError} from '../shared/errors.js';
import type {ImageAsset} from '../shared/room-model.js';
import {modelTraces} from './support/model-traces.js';

const MiB = 1024 * 1024;
const grant = {mode:'pixels',scopeRevision:'verified'} as const;
const file = (asset: ImageAsset) => 'private/snapshots/'+asset.id+'.png';
function asset(id: string, byteLength: number, label = id): ImageAsset {
  return {originPeerId:'peer',sourceSessionId:'session',sourceEpoch:'epoch',sourceTurnId:'turn',sourceImageId:id,
    id,label,byteLength,width:1024,height:768,mimeType:'image/png',variant:'original',createdAt:0,expiresAt:1000};
}

interface Batch {phase:string;seen:number;count:number;raw:number;sent:number;encoded:number;path:boolean}
const sizes: Record<string,number> = {one:1,half:8*MiB,exact:16*MiB,over:16*MiB+1,narrow:8*MiB,preview:8*MiB,
  direct:6016*1024,pickup:6016*1024,screen:5*MiB,limitPreview:6*MiB,limitFailed:6*MiB,
  line:2*MiB,mod:2*MiB,fit:1,short:1,aligned:3,otherFormat:1,missing:1};


function edgeEnvelope(wire: readonly ImageWireBlock[]) {
  const lastTitle=wire.at(-2)?.type==='image'?wire.at(-3):wire.at(-2);
  const label=lastTitle && 'text' in lastTitle ? lastTitle.text : '';
  const room=label.startsWith('short')?7:label.startsWith('aligned')?4:8;
  const size=Buffer.byteLength(JSON.stringify({wire,padding:''}));
  return {wire,padding:'x'.repeat(IMAGE_LEGACY_MCP_LIMIT.payload_bytes-size-room)};
}

const injection=(wire:readonly ImageWireBlock[])=>({jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'thread/inject_items',
  params:codexPickupInjection({sessionId:'会话'} as Peer,{mcpNamespace:'nxbridge'} as Endpoint,
    'nxbridge-room-'+'0'.repeat(36),wire as CodexFunctionOutput)});

for (const [name,frames] of modelTraces<Batch>('imageAdmission')) test('图片预算回放 '+name, async () => {
  const submitted=frames.findIndex(frame=>frame.event==='submit');
  assert.ok(submitted>0);
  const route=frames[0]!.event,batch=frames.slice(1,submitted),expected=frames[submitted]!.state;
  const events=batch.map(frame=>frame.event),assets: ImageAsset[]=[],chosen: string[]=[];
  const revoked=events.some(event=>['unknown','changed','rejected'].includes(event));
  for (const [i,{event,state}] of batch.entries()) {
    const n=sizes[event];
    if (event==='otherMember'||['unknown','changed','rejected'].includes(event))continue;
    assert.ok(n,event);
    const a=asset('id-'+i,n,event);
    if (event==='otherFormat') a.mimeType='image/webp';
    assets.push(a);
    if (!revoked && state.count>frames[i]!.state.count) chosen.push(a.id);
  }
  const has=(...names:string[])=>events.some(event=>names.includes(event));
  const edge=route==='edge',codexImageHook=route==='pickup';
  const format=route==='mod'?'claude-mod':route==='direct'?'codex-function':route==='agy'?'agy-acp':
    edge||codexImageHook||route==='legacy'?'mcp':assert.fail('未知图片线路 '+route);
  const {wire,renderedRefs,remainingRefs}=await renderImages({
    text:'原文',format,assets,grant:revoked?{mode:'reference',reason:'blocked_scope'}:grant,
    receiver:codexImageHook?'codex':undefined,codexImageHook,
    envelope:edge?edgeEnvelope:format==='codex-function'?injection:undefined,
  },{
    file:a=>{assert.ok(!revoked);return file(a);},
    read:async a=>{
      assert.ok(!revoked);
      if(a.label==='missing')throw new BridgeError('image_ref_unavailable','已丢失的快照');
      return Buffer.alloc(a.byteLength,5);
    },

    preview:has('preview','limitPreview')?async()=>({mimeType:'image/png',width:512,height:384,bytes:Buffer.alloc(1024)}):
      has('limitFailed')?async()=>undefined:undefined,
  });
  assert.deepEqual(renderedRefs,chosen);
  assert.deepEqual(remainingRefs,assets.map(a=>a.id).filter(id=>!chosen.includes(id)));
  const data=wire.flatMap(block=>block.type==='image'?['source' in block?block.source.data:block.data]:
    block.type==='input_image'?[block.image_url.split(',')[1]!]:[]);
  const actual={phase:'sent',seen:Math.min(9,remainingRefs.length+renderedRefs.length),count:data.length,
    raw:assets.filter(a=>renderedRefs.includes(a.id)).reduce((n,a)=>n+a.byteLength,0),
    sent:data.reduce((n,value)=>n+Buffer.byteLength(value,'base64'),0),encoded:data.reduce((n,value)=>n+value.length,0),
    path:wire.some(block=>'text' in block && block.text.includes('private/snapshots/'))};
  assert.deepEqual(actual,expected);
  assert.deepEqual(frames.at(-1)!.state,expected);
});

test('实际封套含正文转义、回执、MCP 追加摘要和 Mod 缩进换行，恰好用满后多一字节退为引用',async()=>{
  const original='正文\\\"\n回执',source=asset('ref',3,'图\\一');
  const read=async(a:ImageAsset)=>Buffer.alloc(a.byteLength,9);
  for(const [format,codexImageHook,cap,limit] of [
    ['codex-function',false,8*MiB,IMAGE_ROUTE_LIMITS.codex],
    ['mcp',true,8*MiB-256*1024,IMAGE_CODEX_MCP_LIMIT],
    ['mcp',false,2*MiB-256*1024,IMAGE_LEGACY_MCP_LIMIT],
    ['claude-mod',false,4*MiB,IMAGE_ROUTE_LIMITS.claude],
  ] as const){
    const pack=(wire:readonly ImageWireBlock[])=>format==='claude-mod'?JSON.stringify({result:wire},null,2)+'\n':
      format==='mcp'?JSON.stringify({jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,result:{content:wire}})+'\n'+' '.repeat(IMAGE_MCP_HINT_BYTES):
      JSON.stringify(injection(wire));
    const input:ImageRenderInput={text:original,assets:[source],format,grant,receiver:'codex',codexImageHook,
      envelope:format==='codex-function'?injection:undefined};
    const sample=await renderImages(input,{file,read});
    const room=cap-Buffer.byteLength(pack(sample.wire))+4;
    const text=original+'x'.repeat(room%4+3);
    const a={...source,byteLength:3*(Math.floor(room/4)-1)};
    assert.ok(a.byteLength<limit.raw_bytes);
    const exact=await renderImages({...input,assets:[a,a],text,textWithExtras:text+'x'},{file,read});
    assert.deepEqual(exact.renderedRefs,[a.id]);
    assert.equal(exact.extrasOmitted,undefined);
    assert.equal(Buffer.byteLength(pack(exact.wire)),cap);

    let reads=0;
    const escaped=await renderImages({...input,assets:[a],text,textWithExtras:text+'\n'},{
      file,read:asset=>{reads++;return read(asset);},preview:async()=>assert.fail('可选文本不得触发预览'),
    });
    assert.equal(reads,1);
    assert.deepEqual(escaped.renderedRefs,[a.id]);
    assert.equal(escaped.extrasOmitted,'image_budget');
    assert.equal(Buffer.byteLength(pack(escaped.wire)),cap-1);
    const over=await renderImages({...input,assets:[a],text:text+'xx'},{file,read:async()=>assert.fail('超限不得读图')});
    assert.deepEqual(over.remainingRefs,[a.id]);
  }
});

test('累计编码超限的普通图只留引用，不读文件或生成预览，后续小图仍可加入',async()=>{
  const assets=[asset('first',2*MiB),asset('second',2*MiB),asset('last',1)];
  const read:string[]=[],files:string[]=[];
  const result=await renderImages({format:'claude-mod',assets,grant,text:'原文'},{
    file:a=>{files.push(a.id);return file(a);},
    read:async a=>{read.push(a.id);return Buffer.alloc(a.byteLength);},
    preview:async()=>({mimeType:'image/png',width:128,height:96,bytes:Buffer.alloc(1024)}),
  });
  assert.deepEqual(read,['first','last']);
  assert.deepEqual(files,[]);
  assert.deepEqual(result.renderedRefs,['first','last']);
  assert.deepEqual(result.remainingRefs,['second']);
  const text=result.wire.flatMap(block=>'text'in block?[block.text]:[]).join('\n');
  assert.match(text,/second/);
  assert.doesNotMatch(text,/private\/snapshots|preview/);
});

test('读取快照后最终封套增长时，连同已选图片的独立补位一起核算',async()=>{
  const a=asset('ref',1);
  let padding='';
  const envelope=(wire:readonly ImageWireBlock[])=>({wire,padding});
  const input:ImageRenderInput={format:'mcp',assets:[a],grant,text:'正文',envelope};
  const sample=await renderImages(input,{file,read:async()=>Buffer.alloc(1)});
  const size=Buffer.byteLength(JSON.stringify(envelope(sample.wire)));
  await assert.rejects(renderImages(input,{file,read:async()=>{
    padding='x'.repeat(IMAGE_LEGACY_MCP_LIMIT.payload_bytes-size+1);
    return Buffer.alloc(1);
  }}),{code:'image_render_limit'});
});

test('Gemini 的 16 MiB 原图和预留的整块工作提醒可进入 32 MiB ACP 帧',async()=>{
  const ref=asset('full',16*MiB),sessionId='会话',notice={type:'text',text:'\x00'.repeat(IMAGE_LIMITS.textBytes)};
  const envelope=(prompt:readonly unknown[])=>({jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'session/prompt',params:{sessionId,prompt}});
  const input: ImageRenderInput={format:'agy-acp',text:'回执',grant,assets:[ref],envelope};
  const {wire,renderedRefs}=await renderImages(input,{file,read:async()=>Buffer.alloc(16*MiB)});
  assert.deepEqual(renderedRefs,[ref.id]);
  const actual=Buffer.byteLength(JSON.stringify(envelope([notice,...wire]))+'\n');
  assert.ok(actual>16*MiB && actual<32*MiB);
});

test('超过线路的透明截图生成有标注的无损预览，按 EXIF 方向展示并保留原图和引用',async()=>{
  const width=1024,height=512,data=Buffer.alloc(width*height*4,255);
  data[0]=0;data[3]=128;
  const exif=Buffer.from('49492a0008000000010012010300010000000600000000000000','hex');
  const raw=Buffer.from(encode({width,height,data},{colorType:ColorType.COLOR_ALPHA,deflateLevel:0,exif}));
  assert.ok(raw.length>IMAGE_LEGACY_MCP_LIMIT.raw_bytes);
  const a={...asset('screen',raw.length),width,height};
  const result=await renderImages({format:'mcp',receiver:'codex',assets:[a],text:'正文',grant},{file,read:async()=>raw,preview:imagePreview});
  const [text,label,block]=result.wire;
  assert.deepEqual(text,{type:'text',text:'正文'});
  assert.deepEqual(result.renderedRefs,['screen']);
  assert.ok(label?.type==='text');
  assert.match(label.text,/img:screen.*preview 512×1024.*original 1024×512.*Fine text.*private\/snapshots\/screen.png/);
  assert.ok(block?.type==='image'&&'data'in block&&block.mimeType==='image/png');
  const preview=decode(Buffer.from(block.data,'base64'));
  assert.deepEqual([preview.width,preview.height,preview.exif],[height,width,undefined]);
  assert.deepEqual([...preview.data.subarray(4*(height-1),4*height)],[0,255,255,128]);
  assert.deepEqual([...decode(raw).data.subarray(0,4)],[0,255,255,128]);
});

test('照片预览在 PNG 超出预算后转 JPEG，失败或超时仍可交付后面的原图',async()=>{
  const width=640,height=480,data=Buffer.alloc(width*height*4,255);
  let seed=1;
  for(let i=0;i<data.length;i+=4)for(let c=0;c<3;c++)data[i+c]=(seed=Math.imul(seed,1664525)+1013904223)>>>24;
  const raw=Buffer.from(encode({width,height,data})),options={host:'claude' as const,maxBytes:600*1024};
  assert.ok(raw.length>options.maxBytes);
  const preview=await imagePreview(raw,options,performance.now()+IMAGE_LIMITS.previewMs);
  assert.ok(preview?.mimeType==='image/jpeg'&&preview.bytes.length<=options.maxBytes);
  assert.equal(decodeJpeg(preview.bytes).width,width);
  assert.equal(await imagePreview(raw,options,performance.now()-1),undefined);
  const broken=asset('broken',2*MiB),ok=asset('next',3);
  const result=await renderImages({format:'mcp',assets:[broken,ok],text:'正文',grant},
    {file,read:async a=>Buffer.alloc(a.byteLength),preview:imagePreview});
  assert.deepEqual(result.renderedRefs,[ok.id]);
  assert.deepEqual(result.remainingRefs,[broken.id]);
});
