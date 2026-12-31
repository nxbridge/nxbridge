import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFile, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {crc32, deflateSync} from 'node:zlib';
import {imageReferencesIn, roomImageSelection} from '../broker/delivery/image-references.js';
import {agyImageEvidence, claudeImageEvidence, codexImageEvidence, observedClaudeImageEvidence} from '../broker/rooms/image-evidence.js';
import {RoomImages} from '../broker/rooms/images.js';
import {readCodexPromptImages} from '../hosts/codex/codex-prompt-images.js';
import {ImageCaptureInbox} from '../media/capture-inbox.js';
import {IMAGE_LEGACY_MCP_LIMIT, IMAGE_LIMITS, type ImageCatalog, type ImageMime} from '../media/contracts.js';
import {inspectCapturedImage} from '../media/image-decoder.js';
import {imageReadGrant, isImageAdmissionRejection, type ImageReceiverEvidence} from '../media/read-grant.js';
import {renderImages} from '../media/render.js';
import {ImageSnapshots} from '../media/snapshots.js';
import type {ImageAsset, ImageOrigin} from '../shared/room-model.js';
import {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporary,temporaryDirectory} from './support/temporary.js';

function png(compressed?: Buffer, width = 2): Buffer {
  const frame = (name: string, contents: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), contents]), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(contents.length);crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size,body,crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(2,4); header[8]=8; header[9]=2;
  const pixelRows = Buffer.from([0,255,0,0,0,255,0,0,0,0,255,1,2,3]);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),frame('IHDR',header),
    frame('IDAT',compressed ?? deflateSync(pixelRows)),frame('IEND',Buffer.alloc(0))]);
}

const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAgICAgJCAkKCgkNDgwODRMREBARExwUFhQWFBwrGx8bGx8bKyYuJSMlLiZENS8vNUROQj5CTl9VVV93cXecnNEBCAgICAkICQoKCQ0ODA4NExEQEBETHBQWFBYUHCsbHxsbHxsrJi4lIyUuJkQ1Ly81RE5CPkJOX1VVX3dxd5yc0f/CABEIAAIAAgMBIgACEQEDEQH/xAAnAAEBAAAAAAAAAAAAAAAAAAAABwEBAAAAAAAAAAAAAAAAAAAABv/aAAwDAQACEAMQAAAAioNkP//EABoQAAICAwAAAAAAAAAAAAAAAAECAAUDBBH/2gAIAQEAAT8Ae3tkZlWy2goPABmef//EABkRAAEFAAAAAAAAAAAAAAAAAAMAAjNysf/aAAgBAgEBPwA85bu1f//EABoRAAAHAAAAAAAAAAAAAAAAAAACAwQ0c7H/2gAIAQMBAT8AcyV7DaP/2Q==','base64');
const webp = Buffer.from('UklGRjQAAABXRUJQVlA4ICgAAACQAQCdASoCAAIAAgA0JaQAAudnt/AA/vvvfvBuB3ihmRUxNSogAAAA','base64');
const gif = Buffer.from('47494638396101000100800000ff00000000002c00000000010001000002024401003b','hex');
const origin = {originPeerId:'peer',sourceSessionId:'session',sourceEpoch:'epoch',sourceTurnId:'turn'};
const renderGrant = {mode:'pixels',scopeRevision:'test'} as const;
const refGrant = {mode:'reference',reason:'unknown_provider'} as const;

class Catalog implements ImageCatalog {
  readonly values = new Map<string, ImageAsset>();
  readonly retained = new Set<string>();
  get(id: string): ImageAsset | undefined {return this.values.get(id);}
  byOrigin(origin: ImageOrigin): ImageAsset | undefined {
    return [...this.values.values()].find(asset => asset.originPeerId===origin.originPeerId
      && asset.sourceSessionId===origin.sourceSessionId && asset.sourceEpoch===origin.sourceEpoch
      && asset.sourceTurnId===origin.sourceTurnId && asset.sourceImageId===origin.sourceImageId);
  }
  add(asset: ImageAsset): ImageAsset {this.values.set(asset.id,asset);return asset;}
  unreferencedExpired(now = Date.now()): ImageAsset[] {
    return [...this.values.values()].filter(asset => asset.expiresAt<=now&&!this.retained.has(asset.id));
  }
  deleteUnreferenced(id: string, now = Date.now()): boolean {
    return this.unreferencedExpired(now).some(asset => asset.id===id)&&this.values.delete(id);
  }
}

test('PNG/JPEG 完整验证，WebP/GIF 保留原始格式及尺寸', async () => {
  const formats: [ImageMime, Buffer, number][] = [['image/png',png(),2],['image/jpeg',jpeg,2],['image/webp',webp,2],['image/gif',gif,1]];
  const decoded = await Promise.all(formats.map(async ([mimeType, bytes, n]) => {
    assert.deepEqual(await inspectCapturedImage(bytes),{mimeType,width:n,height:n});
  }));
  assert.equal(decoded.length,4);
  const deflateError = png(Buffer.from([0,1,2,3]));
  await assert.rejects(inspectCapturedImage(deflateError),{code:'image_invalid'});
  await assert.rejects(inspectCapturedImage(png(undefined,IMAGE_LIMITS.dimension+1)),{code:'image_dimensions'});
  await assert.rejects(inspectCapturedImage(jpeg.subarray(0,-2)),{code:'image_invalid'});
  await assert.rejects(inspectCapturedImage(webp.subarray(0,-1)),{code:'image_invalid'});
  const gifAnimation = Buffer.concat([gif.subarray(0,-1),gif.subarray(19)]);
  assert.deepEqual(await inspectCapturedImage(gifAnimation),{mimeType:'image/gif',width:1,height:1});
});

test('自定义线路首次只交付引用，确认后方能发图，拒绝同时撤销其他会话可复用的证据',async t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const peer=store.register(registration('claude','custom')),endpoint=store.endpoint(peer.id)!;
  const state={sessionId:peer.sessionId!,model:'custom-vision',providerMode:'anthropic' as const,baseUrl:'https://gateway.test'};
  const evidence=claudeImageEvidence(peer,endpoint,'claude-mod',state,true)!;
  let calls=0;
  const make=()=>new RoomImages(home,store,{receiverEvidence:()=>({...evidence,probe:async()=>{calls++;return true;}})});
  const media=make();
  const capture=await media.captureClaude(peer,{host:'claude',sessionId:peer.sessionId!,turnId:'turn',callId:'capture'},
    {phase:'capture',images:[{sourceImageId:'paste',label:'截图',mediaType:'image/png',data:png().toString('base64')}]});
  if(capture.status!=='captured')throw Error('采集未完成');
  const asset=store.media.get(capture.images[0]!.id)!;
  const fail=(code:string)=>new RoomImages(home,store,{receiverEvidence:()=>{throw new BridgeError(code,'读取失败');}});
  assert.deepEqual((await fail('timeout').render(peer,endpoint,'claude-mod','正文',[asset])).remainingRefs,[asset.id]);
  await assert.rejects(fail('member_disabled').render(peer,endpoint,'claude-mod','正文',[asset]),{code:'member_disabled'});
  await media.render(peer,endpoint,'claude-mod','正文',[]);
  await media.render(peer,endpoint,'claude-mod','正文',[{...asset,mimeType:'image/gif'}]);
  await media.render(peer,endpoint,'claude-mod','正文',[{...asset,byteLength:IMAGE_LIMITS.inlineBytes+1}]);
  await assert.rejects(media.render(peer,endpoint,'claude-mod','x'.repeat(IMAGE_LIMITS.textBytes+1),[asset]),{code:'image_text_limit'});
  assert.equal(calls,0);
  assert.deepEqual((await media.render(peer,endpoint,'claude-mod','正文',[asset])).remainingRefs,[asset.id]);
  await new Promise(resolve=>setImmediate(resolve));
  const granted=await make().render(peer,endpoint,'claude-mod','正文',[asset]);
  assert.deepEqual(granted.renderedRefs,[asset.id]);
  assert.equal(granted.imageCurrent?.(),true);
  assert.ok(media.recordNativeRejection(peer,granted.scopeRevision!,{status:415}));
  assert.equal(granted.imageCurrent?.(),false);
  evidence.routeGeneration='new-generation';
  assert.deepEqual((await make().render(peer,endpoint,'claude-mod','正文',[asset])).remainingRefs,[asset.id]);
  assert.equal(calls,1);
});

test('原生采集快照保留原字节、同源复用、权限及引用保留', async t => {
  const catalog = new Catalog(), snapshots = new ImageSnapshots(temporary(t),catalog);
  const original = png();
  const input = {origin,variant:'host_prepared' as const,images:[{sourceImageId:'#1',label:'测试截图',mediaType:'image/png',data:original}]};
  const [asset] = await snapshots.capture(input);
  assert.ok(asset);
  const [again] = await snapshots.capture(input);
  assert.equal(again?.id,asset.id);
  assert.deepEqual(await readFile(snapshots.file(asset)),original);
  const actor = {peerId:'peer',sessionId:'session',epoch:'epoch'};
  assert.deepEqual(snapshots.resolveForSend({actor,selectedRefs:[asset.id]}),[{ref:asset.id}]);
  assert.throws(()=>snapshots.resolveForSend({actor:{...actor,epoch:'other'},selectedRefs:[asset.id]}),{code:'image_ref_unavailable'});
  const stranger = {peerId:'other',sessionId:'other',epoch:'other'};
  assert.throws(()=>snapshots.resolveForSend({actor:stranger,selectedRefs:[asset.id]}),{code:'image_ref_unavailable'});
  assert.deepEqual(snapshots.resolveForSend({actor:stranger,selectedRefs:[],authorizedForwardRefs:[asset.id]}),[]);
  assert.deepEqual(snapshots.resolveForSend({actor:stranger,selectedRefs:[asset.id],authorizedForwardRefs:[asset.id]}),[{ref:asset.id}]);
  catalog.retained.add(asset.id);
  assert.equal(await snapshots.collectExpired(asset.expiresAt+1),0);
  assert.deepEqual(await snapshots.read(asset),original);
  catalog.retained.clear();
  assert.equal(await snapshots.collectExpired(asset.expiresAt+1),1);
  await assert.rejects(snapshots.read(asset),{code:'image_ref_unavailable'});
});

test('未知能力和 WebP/GIF 只暴露引用，其他格式使用各宿主的原生块', async t => {
  const attachments = (['image/png','image/webp','image/jpeg','image/gif'] as const).map((mimeType, i) => ({
    ...origin,id:'image-'+i,sourceImageId:'#'+i,mimeType,label:'测试 '+i,byteLength:3,width:1,height:1,
    variant:'host_prepared' as const,createdAt:1,expiresAt:1000,
  }));
  const read: string[] = [], file: string[] = [];
  const snapshots = {
    read: async (asset: ImageAsset) => {read.push(asset.id); return Buffer.from([1,2,3]);},
    file: (asset: ImageAsset) => {file.push(asset.id); return 'fixture/private/image-file';},
  };
  for (const format of ['mcp','agy-acp','claude-mod','codex-function'] as const) {
    const value = await renderImages({format,text:'一条信件',assets:attachments,grant:renderGrant},snapshots);
    assert.deepEqual(value.renderedRefs,['image-0','image-2']);
    assert.deepEqual(value.remainingRefs,['image-1','image-3']);
    const image = value.wire[2];
    if (format==='claude-mod') assert.deepEqual(image,{type:'image',source:{type:'base64',media_type:'image/png',data:'AQID'}});
    else if (format==='codex-function') assert.deepEqual(image,{type:'input_image',image_url:'data:image/png;base64,AQID'});
    else assert.deepEqual(image,{type:'image',mimeType:'image/png',data:'AQID'});
  }
  assert.deepEqual(read,['image-0','image-2','image-0','image-2','image-0','image-2','image-0','image-2']);
  const huge = {...attachments[0]!,byteLength:IMAGE_LIMITS.inlineBytes};
  const value = await renderImages({format:'mcp',text:'大图',assets:[huge],grant:refGrant},snapshots);
  assert.equal(value.renderedRefs.length,0);
  assert.deepEqual(file,[]);
  const large = await renderImages({format:'mcp',text:'大图',assets:[huge],grant:renderGrant},snapshots);
  assert.match(JSON.stringify(large.wire),/fixture\/private\/image-file/);
  assert.deepEqual(file,[huge.id]);
  const actualEnvelope = (wire: unknown) => ({wire,metadata:'x'.repeat(IMAGE_LEGACY_MCP_LIMIT.payload_bytes-200)});
  const bounded = await renderImages({format:'mcp',text:'只保留元数据',assets:[{...attachments[0]!,byteLength:1024}],grant:renderGrant,
    envelope:actualEnvelope},snapshots);
  assert.deepEqual(bounded.remainingRefs,['image-0']);
  assert.ok(Buffer.byteLength(JSON.stringify(actualEnvelope(bounded.wire)))<=IMAGE_LEGACY_MCP_LIMIT.payload_bytes);
  t.diagnostic('四种原生结果形态与实际序列化包络校验通过。');
});

test('分片采集绑定原始用户提示，完整提交后才返回引用', async t => {
  const home = temporary(t);
  const snapshots = new ImageSnapshots(home,new Catalog()), inbox = new ImageCaptureInbox(home,snapshots);
  const bytes = png();
  const staged = await inbox.accept(origin,{phase:'begin',images:[{sourceImageId:'paste-1',label:'用户截图',mediaType:'image/png',byteLength:bytes.length}]});
  assert.equal(staged.status,'staging');
  if(staged.status!=='staging')throw new Error('采集分片入口缺少标识');
  const chunk = {phase:'chunk' as const,uploadId:staged.uploadId,imageIndex:0,offset:0,data:bytes.subarray(0,7).toString('base64')};
  await assert.rejects(inbox.accept({...origin,sourceTurnId:'other'},chunk),{code:'image_capture_expired'});
  assert.deepEqual(await inbox.accept(origin,chunk),{status:'chunk_saved',nextOffset:7});
  await assert.rejects(inbox.accept(origin,chunk),{code:'image_capture_expired'});
  await inbox.accept(origin,{...chunk,offset:7,data:bytes.subarray(7).toString('base64')});
  const result = await inbox.accept(origin,{phase:'finish',uploadId:staged.uploadId});
  assert.equal(result.status,'captured');
  await assert.rejects(inbox.accept(origin,{phase:'finish',uploadId:staged.uploadId}),{code:'image_capture_expired'});
  const retry = {phase:'begin',images:[{sourceImageId:'paste-1',label:'重试',mediaType:'image/png',byteLength:bytes.length}]} as const;
  assert.deepEqual(await inbox.accept(origin,retry),{...result,status:'already_captured'});
  for (const other of [{originPeerId:'other'}, {sourceSessionId:'other'}, {sourceEpoch:'other'}, {sourceTurnId:'other'}]) {
    assert.equal((await inbox.accept({...origin,...other},retry)).status,'staging');
  }
});

test('重试包含已保存和待保存图片时沿用已保存的引用并保留整批顺序', async t => {
  const home = temporary(t), catalog = new Catalog(), bytes = png();
  const firstInbox = new ImageCaptureInbox(home,new ImageSnapshots(home,catalog));
  const first = {sourceImageId:'EFA001CE',label:'已经保存的图',mediaType:'image/png'};
  const data = bytes.toString('base64');
  const original = await firstInbox.accept(origin,{phase:'capture',images:[{...first,data}]});
  if (original.status !== 'captured') throw Error('初次采集未完成');
  const inbox = new ImageCaptureInbox(home,new ImageSnapshots(home,catalog));
  const alreadySaved = {...first,sourceImageId:first.sourceImageId.toLowerCase(),label:'不覆盖原有名称'};
  const direct = {phase:'capture',images:[{...alreadySaved,data:'无效的旧载荷'}]} as const;
  assert.deepEqual(await inbox.accept(origin,direct),{...original,status:'already_captured'});
  await assert.rejects(inbox.accept({...origin,sourceTurnId:'other'},direct),{code:'image_invalid'});
  const newDirect = {sourceImageId:'new-direct',label:'直接重试新增的图',mediaType:'image/png',data};
  const mixedDirect = await inbox.accept(origin,{phase:'capture',images:[newDirect,...direct.images]});
  if (mixedDirect.status !== 'captured') throw Error('混合采集未完成');
  assert.deepEqual(mixedDirect.images.map(image=>image.label),[newDirect.label,first.label]);
  assert.deepEqual(mixedDirect.images[1],original.images[0]);

  const newStaged = {sourceImageId:'new-staged',label:'分片重试新增的图',mediaType:'image/png',byteLength:bytes.length};
  const staged = await inbox.accept(origin,{phase:'begin',images:[{...alreadySaved,byteLength:bytes.length},newStaged]});
  if (staged.status !== 'staging') throw Error('混合采集没有开始分片');
  const chunk = {phase:'chunk',uploadId:staged.uploadId,offset:0} as const;
  await inbox.accept(origin,{...chunk,imageIndex:0,data:Buffer.alloc(bytes.length).toString('base64')});
  await inbox.accept(origin,{...chunk,imageIndex:1,data});
  const mixedStaged = await inbox.accept(origin,{phase:'finish',uploadId:staged.uploadId});
  if (mixedStaged.status !== 'captured') throw Error('混合采集没有完成分片');
  assert.deepEqual(mixedStaged.images.map(image=>image.label),[first.label,newStaged.label]);
  assert.deepEqual(mixedStaged.images[0],original.images[0]);
  assert.equal(catalog.values.size,3);
});

test('Codex 只从已绑定会话和轮次提取用户输入中带原生编号的图片', async t => {
  const file = path.join(temporary(t),'rollout.jsonl');
  const encoded = 'data:image/png;base64,'+png().toString('base64');
  const rows = [
    {type:'session_meta',payload:{id:'examined-session'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'older-turn'}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,wrong'}]}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'current-turn'}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<image name=[Image #1] path="/示例目录/引用 \"图片\".png">'},
      {type:'input_image',image_url:encoded},{type:'input_text',text:'</image>'}]}},
    {type:'response_item',payload:{type:'function_call_output',output:[{type:'input_image',image_url:'data:image/png;base64,untrusted'}]}},
  ];
  await writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  const source = {transcriptPath:file,sessionId:'examined-session',turnId:'current-turn'};
  const images = await readCodexPromptImages(source);
  assert.equal(images[0]?.sourceImageId,'#1');
  assert.deepEqual(images[0]?.data,png());
  const output = JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(6*1024*1024)}})+'\n';
  for (let index=0;index<9;index++) await appendFile(file,output);
  assert.deepEqual((await readCodexPromptImages(source, new Set(['#1'])))[0]?.data,png());
  const fresh = path.join(path.dirname(file),'cold-rollout.jsonl');
  await writeFile(fresh,await readFile(file));
  assert.deepEqual((await readCodexPromptImages({...source,transcriptPath:fresh}))[0]?.data,png());
  await assert.rejects(readCodexPromptImages({...source,turnId:'older-turn'}),{code:'image_source_unavailable'});
  await assert.rejects(readCodexPromptImages({...source,sessionId:'another-session'}),{code:'image_source_unavailable'});
  await appendFile(file,JSON.stringify({type:'event_msg',payload:{type:'task_started',turn_id:'next-turn'}})+'\n');
  await assert.rejects(readCodexPromptImages(source),{code:'image_source_unavailable'});
});

test('Codex 同轮图片尚未落盘时保留起点，追加完整记录后即可提取',async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='session',turnId='turn';
  const source={transcriptPath:file,sessionId,turnId};
  const row=(value:unknown)=>JSON.stringify(value)+'\n';
  const start=row({type:'event_msg',payload:{type:'task_started',turn_id:turnId}});
  const input=row({type:'response_item',payload:{type:'message',role:'user',content:[
    {type:'input_text',text:'<image name=[Image #1]>'},
    {type:'input_image',image_url:'data:image/png;base64,'+png().toString('base64')},
    {type:'input_text',text:'</image>'},
  ]}});
  await writeFile(file,row({type:'session_meta',payload:{id:sessionId}})+start);
  await assert.rejects(readCodexPromptImages(source),{code:'image_source_unavailable'});
  await appendFile(file,input.slice(0,-1));
  await assert.rejects(readCodexPromptImages(source),{code:'image_source_unavailable'});
  await appendFile(file,'\n'+row({type:'event_msg',payload:{type:'turn_aborted',turn_id:'older'}}));
  assert.deepEqual((await readCodexPromptImages(source))[0]?.data,png());
  await appendFile(file,row({type:'event_msg',payload:{type:'thread_rolled_back'}})+input);
  await assert.rejects(readCodexPromptImages(source),{code:'image_source_unavailable'});
  await appendFile(file,start+input);
  assert.deepEqual((await readCodexPromptImages(source))[0]?.data,png());
});

test('保留引用词法边界和实际模型服务的用户授权范围', () => {
  const ref = '09b7ba10-3884-4b67-8476-f859b447413e';
  const example = '示例 `nxref:img:#2`，引用 “nxref:img:#3”，实际 nxref:img:#1。\n'+'nxref:img:'+ref+'; nxref:img:tool#7';
  assert.deepEqual(imageReferencesIn(example),['#1',ref]);
  const evidence: ImageReceiverEvidence = {
    nativeSessionId:'native',routeGeneration:'runtime',renderer:'mcp',rendererReady:true,model:'vision',vision:'supported',
    provider:{kind:'custom',scope:'https://gateway.example.test/v1'},
  };
  assert.deepEqual(imageReadGrant(evidence),refGrant);
  const options = {userOptIn:{providerScope:evidence.provider.scope,model:evidence.model}};
  assert.equal(imageReadGrant(evidence,options).mode,'pixels');
  assert.equal(imageReadGrant({...evidence,model:'other'},options).mode,'reference');
  assert.deepEqual(imageReadGrant(evidence,{...options,blocked:()=>true}),{mode:'reference',reason:'blocked_scope'});
  assert.equal(isImageAdmissionRejection(400,'input_image format not supported'),true);
  assert.equal(isImageAdmissionRejection(400,'invalid tool input'),false);
});

test('房间只链接明确选中的图片；转发须经当前成员代次的可见信件', async t => {
  const home = temporary(t), store = new Store(':memory:');
  t.after(() => store.close());
  const media = new RoomImages(home, store);
  const sender = store.register(registration('claude', 'source'));
  const recipient = store.register(registration('codex', 'recipient'));
  const outsider = store.register(registration('codex', 'outside'));
  const other = store.register(registration('claude', 'other'));
  const room = store.rooms.create([sender.id, recipient.id, other.id]);
  const context = (peer: typeof sender) => ({room, peer, member: store.rooms.membership(room.id, peer.id)!});
  const actor = (peer: typeof sender) => ({host: peer.host, sessionId: peer.sessionId!, callId: 'test'});
  const capture = await media.captureClaude(sender, {...actor(sender),turnId:'native-turn'}, {phase:'capture', images:['1','2'].map(n => ({
    sourceImageId:n, label:'图片 '+n, mediaType:'image/png', data:png().toString('base64'),
  }))});
  assert.equal(capture.status, 'captured');
  if (capture.status !== 'captured') throw Error('采集未完成');
  const [first, second] = capture.images.map(image => image.id) as [string, string];
  const content = roomImageSelection(`可用 nxref:img:${first}，示例 \`nxref:img:${second}\`。\n> [img:${second}]`);
  assert.deepEqual(content.refs, [first]);
  const attachments = media.attachments(context(sender), actor(sender), content.refs);
  assert.deepEqual(attachments, [{ref:first}]);
  assert.throws(() => media.attachments(context(recipient), actor(recipient), [first]), {code:'image_ref_unavailable'});
  const letter = store.rooms.accept({roomId:room.id, senderId:sender.id, expectedRevision:room.revision,
    body:content.body, contentType:'text_images', attachments, addressees:[{peerId:recipient.id,replyRequired:false}], callId:'letter'});
  const prior = context(recipient);
  assert.deepEqual(media.assetsForMember(prior, [first]).map(asset => asset.id), [first]);
  assert.deepEqual(media.attachments(prior, actor(recipient), [first]), [{ref:first}]);
  assert.throws(() => media.attachments(prior, actor(recipient), [second]), {code:'image_ref_unavailable'});
  const elsewhere = store.rooms.create([outsider.id, store.register(registration('claude','outside-partner')).id]);
  const foreign = {room:elsewhere, peer:outsider, member:store.rooms.membership(elsewhere.id, outsider.id)!};
  assert.throws(() => media.attachments(foreign, actor(outsider), [first]), {code:'image_ref_unavailable'});
  store.rooms.leave(room.id,recipient.id);
  store.rooms.join(room.id,recipient.id);
  assert.throws(() => media.assetsForMember(prior, [first]), {code:'room_membership_changed'});
  assert.throws(() => media.assetsForMember(context(recipient), [first]), {code:'image_ref_unavailable'});
  assert.deepEqual(store.rooms.message(letter.message.id)?.attachments, [{ref:first}]);
  const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
  assert.equal(await media.collectExpired(future), 1);
  assert.ok(store.media.get(first));
  assert.equal(store.media.get(second), undefined);
});

test('未配对的根 Claude 可以在首次粘贴时登记，加入房间后明确选择原引用', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const media = new RoomImages(temporary(t),store);
  const claude = store.register(registration('claude','claude'));
  const codex = store.register(registration('codex','codex'));
  const actor = {host:claude.host, sessionId:claude.sessionId!, turnId:'paste-turn', callId:'paste'};
  const images = {
    phase:'capture',images:[{sourceImageId:'paste',label:'图片',mediaType:'image/png',data:png().toString('base64')}],
  } as const;
  assert.equal(store.cooperationFor(claude.id),undefined);
  await assert.rejects(media.captureClaude(claude,{...actor,via:'child'},images),{code:'image_source_unavailable'});
  const captured = await media.captureClaude(claude,actor,images);
  if (captured.status !== 'captured') throw Error('采集未完成');
  const pair = store.pair(claude.id,codex.id);
  assert.deepEqual(await media.captureClaude(claude,actor,images),{...captured,status:'already_captured'});
  const newcomer = store.register(registration('codex','newcomer'));
  const room = store.rooms.promotePair(pair.id,newcomer.id,store.rooms.room(pair.id)!.revision);
  const context = {room,peer:claude,member:store.rooms.membership(room.id,claude.id)!};
  const ref = captured.images[0]!.id;
  assert.deepEqual(media.attachments(context,actor,[ref]),[{ref}]);
});

test('Claude 原生短编号在上传时显示等待，完成后只由原轮次解析成持久引用', async t => {
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const media=new RoomImages(temporary(t),store);
  const source=store.register(registration('claude','source'));
  const recipient=store.register(registration('claude','recipient'));
  const room=store.rooms.create([source.id,recipient.id]);
  const context=(peer:typeof source)=>({room,peer,member:store.rooms.membership(room.id,peer.id)!});
  const actor=(peer:typeof source)=>({host:peer.host,sessionId:peer.sessionId!,turnId:'current-paste',callId:'test'});
  const alias='A8e9002F', bytes=png();
  const selection=roomImageSelection('以下截图 [img:'+alias+']',[alias.toLowerCase()]);
  assert.deepEqual(selection,{body:'以下截图 ',refs:[alias.toLowerCase()]});
  assert.throws(()=>media.attachments(context(source),actor(source),[alias]),{code:'image_ref_unavailable'});
  const upload=await media.captureClaude(source,actor(source),{phase:'begin',images:[
    {sourceImageId:alias,label:'截图',mediaType:'image/png',byteLength:bytes.length},
  ]});
  if(upload.status!=='staging')throw Error('分片上传未开始');
  assert.throws(()=>media.attachments(context(source),actor(source),selection.refs),{code:'ref_pending'});
  assert.throws(()=>media.attachments(context(recipient),actor(recipient),selection.refs),{code:'image_ref_unavailable'});
  assert.throws(()=>media.attachments(context(source),{...actor(source),turnId:'previous-paste'},selection.refs),{code:'image_ref_unavailable'});
  await media.captureClaude(source,actor(source),{phase:'chunk',uploadId:upload.uploadId,imageIndex:0,offset:0,data:bytes.toString('base64')});
  const captured=await media.captureClaude(source,actor(source),{phase:'finish',uploadId:upload.uploadId});
  if(captured.status!=='captured')throw Error('没有完成采集');
  const id=captured.images[0]!.id;
  const attachments=media.attachments(context(source),actor(source),[alias,id]);
  assert.deepEqual(attachments,[{ref:id}]);
  store.rooms.accept({roomId:room.id,senderId:source.id,expectedRevision:room.revision,callId:'sent',body:selection.body,
    contentType:'text_images',attachments,addressees:[{peerId:recipient.id,replyRequired:false}]});
  assert.throws(()=>media.attachments(context(recipient),actor(recipient),[alias]),{code:'image_ref_unavailable'});
  assert.deepEqual(media.attachments(context(recipient),actor(recipient),[id]),[{ref:id}]);
  const directAlias='1010d1ec';
  const small=media.captureClaude(source,actor(source),{phase:'capture',images:[
    {sourceImageId:directAlias,label:'另一张截图',mediaType:'image/png',data:bytes.toString('base64')},
  ]});
  assert.throws(()=>media.attachments(context(source),actor(source),[directAlias]),{code:'ref_pending'});
  const saved=await small;
  if(saved.status!=='captured')throw Error('未完成直接采集');
  assert.deepEqual(media.attachments(context(source),actor(source),[directAlias]),[{ref:saved.images[0]!.id}]);
  const endpoint=store.endpoint(source.id)!;
  store.deactivate(source.id,endpoint.epoch);
  store.saveEndpoint({...endpoint,epoch:'replacement'});
  assert.throws(()=>media.attachments(context(source),actor(source),[alias]),{code:'image_ref_unavailable'});
});

test('Codex 原生编号固定为当前提示的独立快照，未选图片不会登记', async t => {
  const home = temporary(t), store = new Store(':memory:');
  t.after(() => store.close());
  const file = path.join(home,'native.jsonl');
  const media = new RoomImages(home, store);
  const peer = store.register(registration('codex', 'source'));
  const other = store.register(registration('claude', 'other'));
  const room = store.rooms.create([peer.id, other.id]);
  const context = {room, peer, member:store.rooms.membership(room.id, peer.id)!};
  const actor = {host:peer.host, sessionId:peer.sessionId!, turnId:'turn', callId:'call'};
  const source = {transcriptPath:file, sessionId:actor.sessionId, turnId:actor.turnId};
  const rows = [
    {type:'session_meta',payload:{id:actor.sessionId}}, {type:'event_msg',payload:{type:'task_started',turn_id:'turn'}},
    {type:'response_item',payload:{type:'message',role:'user',content:['1','2'].flatMap(n => [
      {type:'input_text',text:`<image name=[Image #${n}]>`},
      {type:'input_image',image_url:'data:image/png;base64,'+(n==='1'?'bad':png().toString('base64'))}, {type:'input_text',text:'</image>'},
    ])}},
  ];
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n')+'\n', 'utf8');
  const original = '转发 nxref:img:#2';
  const prepared = await media.prepareSend(context, actor, roomImageSelection(original).refs, source);
  assert.ok(prepared);
  const id = prepared.sourceRefs.get('#2');
  assert.ok(id);
  assert.deepEqual([...prepared.sourceRefs.keys()], ['#2']);
  assert.deepEqual(roomImageSelection(original, [], prepared.sourceRefs), {body:`转发 nxref:img:${id}`, refs:['#2']});
  assert.deepEqual(media.attachments(context, actor, ['#2'], prepared), [{ref:id}]);
  assert.throws(() => media.attachments(context, {...actor,turnId:'later'}, ['#2'], prepared), {code:'room_membership_changed'});
  assert.equal(store.media.byOrigin({originPeerId:peer.id, sourceSessionId:actor.sessionId, sourceEpoch:prepared.scope.epoch,
    sourceTurnId:'turn', sourceImageId:'#1'}), undefined);
});

test('Codex 首次发信可在尚未配对时准备图片，配对和原轮次图片一起提交',async t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const media=new RoomImages(home,store);
  const peer=store.register(registration('codex','first-sender')),recipient=store.register(registration('claude','new-partner'));
  const actor={host:peer.host,sessionId:peer.sessionId!,turnId:'first-turn',callId:'first-send'};
  const source={transcriptPath:path.join(home,'native.jsonl'),sessionId:actor.sessionId,turnId:actor.turnId};
  const rows=[{type:'session_meta',payload:{id:actor.sessionId}}, {type:'event_msg',payload:{type:'task_started',turn_id:actor.turnId}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<image name=[Image #1]>'},
      {type:'input_image',image_url:'data:image/png;base64,'+png().toString('base64')},{type:'input_text',text:'</image>'}]}}];
  await writeFile(source.transcriptPath,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  const body='第一封信 nxref:img:#1';
  const selection=roomImageSelection(body);
  assert.equal(store.cooperationFor(peer.id),undefined);
  await assert.rejects(media.prepareOwn(peer,{...actor,turnId:'wrong-turn'},selection.refs,source),{code:'image_source_unavailable'});
  const prepared=await media.prepareOwn(peer,actor,selection.refs,source);
  assert.ok(prepared);
  const ref=prepared.sourceRefs.get('#1');
  assert.ok(ref);
  assert.equal(store.cooperationFor(peer.id),undefined);
  const accept=(operation:typeof actor)=>store.transaction(()=>{
    const pair=store.pair(recipient.id,peer.id),room=store.rooms.room(pair.id)!;
    const member=store.rooms.membership(room.id,peer.id)!;
    const attachments=media.attachments({room,member,peer},operation,selection.refs,prepared);
    return store.rooms.accept({roomId:room.id,senderId:peer.id,expectedRevision:room.revision,callId:operation.callId,
      body:roomImageSelection(body,[],prepared.sourceRefs).body,contentType:'text_images',attachments,
      addressees:[{peerId:recipient.id,replyRequired:false}]});
  });
  assert.throws(()=>accept({...actor,turnId:'later'}),{code:'room_membership_changed'});
  assert.equal(store.cooperationFor(peer.id),undefined);
  const saved=accept(actor);
  assert.equal(saved.message.body,`第一封信 nxref:img:${ref}`);
  assert.deepEqual(saved.message.attachments,[{ref}]);
  assert.equal(saved.deliveries[0]?.peerId,recipient.id);
  const room=store.rooms.room(saved.message.roomId)!,member=store.rooms.membership(room.id,peer.id)!;
  const endpoint=store.endpoint(peer.id)!;
  store.deactivate(peer.id,endpoint.epoch);
  store.saveEndpoint({...endpoint,epoch:'new-window'});
  assert.throws(()=>media.attachments({room,member,peer},actor,selection.refs,prepared),{code:'room_membership_changed'});
});

test('两次图片能力观测共用取件时间，复核迟到时只交付正文和引用',async t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const input=registration('claude','receiver');
  input.endpoint.imageReceiver={model:'claude-sonnet-4-6',provider_mode:'anthropic',base_url:null};
  const peer=store.register(input),endpoint=store.endpoint(peer.id)!;
  const large:ImageAsset={...origin,id:randomUUID(),sourceImageId:'1',label:'原图',byteLength:IMAGE_LIMITS.inlineBytes+1,
    mimeType:'image/png',width:2048,height:2048,variant:'original',createdAt:0,expiresAt:1};
  t.mock.timers.enable({apis:['setTimeout']});
  let enter!:()=>void,resume!:()=>void;
  const entered=new Promise<void>(done=>enter=done),release=new Promise<void>(done=>resume=done);
  let first=true;
  const media=new RoomImages(home,store,{receiverEvidence:async(receiver,active,format)=>{
    if(first){first=false;t.mock.timers.tick(5000);}
    else{enter();await release;}
    return active&&observedClaudeImageEvidence(receiver,active,format);
  }});
  const pending=media.render(peer,endpoint,'claude-mod','原文',[large]);
  await entered;
  t.mock.timers.tick(IMAGE_LIMITS.renderMs-5000);
  const result=await pending;
  resume();
  assert.deepEqual(result.wire[0],{type:'text',text:'原文'});
  assert.deepEqual(result.remainingRefs,[large.id]);
  assert.equal(result.imageCurrent,undefined);
  assert.doesNotMatch(JSON.stringify(result.wire),/snapshots|base64/);
});

test('同一端点重新登记模型或重入房间，撤销已准备的图片和原图位置',async t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const input=registration('claude','receiver');
  input.endpoint.imageReceiver={model:'claude-sonnet-4-6',provider_mode:'anthropic',base_url:null};
  const peer=store.register(input),endpoint=store.endpoint(peer.id)!;
  const room=store.rooms.create([peer.id,store.register(registration('codex','a')).id,store.register(registration('codex','b')).id]);
  const [small]=await new ImageSnapshots(home,store.media).capture({origin:{...origin,originPeerId:peer.id},
    variant:'original',images:[{sourceImageId:'1',label:'图',mediaType:'image/png',data:png()}]});
  assert.ok(small);
  const large={...small,id:randomUUID(),byteLength:IMAGE_LIMITS.inlineBytes+1};
  for(const invalidate of [
    ()=>{store.rooms.leave(room.id,peer.id);store.rooms.join(room.id,peer.id);},
    ()=>store.saveEndpoint({...endpoint,imageReceiver:{...input.endpoint.imageReceiver!,model:'claude-opus-4-6'}}),
  ]){
    let calls=0;
    const media=new RoomImages(home,store,{receiverEvidence:(receiver,active,format)=>{
      const observed=active&&observedClaudeImageEvidence(receiver,active,format);
      if(++calls===2)invalidate();
      return observed;
    }});
    const result=await media.render(peer,endpoint,'claude-mod','原文',[small,large]);
    assert.equal(calls,2);
    assert.deepEqual(result.renderedRefs,[]);
    assert.deepEqual(result.remainingRefs,[small.id,large.id]);
    assert.doesNotMatch(JSON.stringify(result.wire),/snapshots|base64/);
    assert.equal(result.imageCurrent,undefined);
  }
});

test('Codex 拒图暂停跨重启和取图入口保留，其他会话、模型和服务仍可收图',async t=>{
  const scratch=temporaryDirectory(),home=scratch.directory,file=path.join(home,'images.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await scratch.cleanup();});
  const first=store.register(registration('codex','first',{state:'ready'})),second=store.register(registration('codex','second',{state:'ready'}));
  const endpoint=store.endpoint(first.id)!;
  const [asset]=await new ImageSnapshots(home,store.media).capture({
    origin:{originPeerId:second.id,sourceSessionId:second.sessionId!,sourceEpoch:store.endpoint(second.id)!.epoch,sourceTurnId:'source'},
    variant:'host_prepared',images:[{sourceImageId:'#1',label:'截图',mediaType:'image/png',data:png()}]});
  assert.ok(asset);
  let model='one',providerId='openai';
  const open=()=>new RoomImages(home,store,{
    receiverEvidence:(peer,route,format)=>route&&codexImageEvidence(peer,route,format,{sessionId:peer.sessionId!,model,providerId,
      config:{model_providers:{other:{base_url:'https://other.test/v1'}}},inputModalities:['image']},true),
    userOptIn:(providerScope,model)=>({providerScope,model}),
  });
  let media=open();
  const render=(peer=first,format:'mcp'|'codex-function'='mcp')=>media.render(peer,store.endpoint(peer.id),format,'保留正文',[asset]);
  const read=await render(),prepared=await render(first,'codex-function');
  assert.ok(read.scopeRevision&&prepared.imageCurrent?.());
  media.exposed(first,endpoint,'failed',[read.scopeRevision]);
  assert.equal(media.rejectExposed(first,endpoint,'failed',{status:400}),true);
  assert.equal(prepared.imageCurrent?.(),false,'同一线路已经准备好的直注也必须撤销');
  store.close();store=new Store(file);media=open();
  assert.deepEqual(media.codexExposure(first,endpoint,'failed')?.rejection,{status:400});
  assert.equal(media.codexExposure(first,endpoint,'other'),undefined);
  const recovered=await render(first,'codex-function');
  assert.deepEqual(recovered.remainingRefs,[asset.id]);
  assert.doesNotMatch(JSON.stringify(recovered.wire),/input_image|snapshots|base64/);
  assert.deepEqual((await render(second)).renderedRefs,[asset.id]);
  model='two';
  assert.deepEqual((await render()).renderedRefs,[asset.id]);
  model='one';providerId='other';
  assert.deepEqual((await render()).renderedRefs,[asset.id]);
  providerId='openai';
  assert.deepEqual((await render()).remainingRefs,[asset.id]);
});

test('实际模型线路和渲染代次改变时停发像素；仅图片拒绝写入持续暂停状态', async t => {
  const home = temporary(t), store = new Store(':memory:');
  t.after(() => store.close());
  const peer = store.register(registration('claude','source'));
  const other = store.register(registration('codex','receiver'));
  store.rooms.create([peer.id, other.id]);
  const endpoint = store.endpoint(peer.id)!;
  const state = {sessionId:peer.sessionId!, model:'claude-opus-4-6', providerMode:'anthropic' as const, baseUrl:null};
  const modern={...state,model:'claude-opus-5-5'};
  assert.equal(imageReadGrant(claudeImageEvidence(peer,endpoint,'claude-mod',modern,true)).mode,'pixels');
  assert.equal(imageReadGrant(claudeImageEvidence(peer,endpoint,'claude-mod',{...modern,inputModalities:['text']},true)).mode,'reference');
  let current = state, reads = 0, switched = false;
  const make = () => new RoomImages(home,store,{receiverEvidence:(peer, endpoint, format) => {
    if (++reads === 2 && switched) current = {...state, model:'not-in-catalog'};
    return endpoint && claudeImageEvidence(peer,endpoint,format,current,true);
  }});
  const media = make();
  const captured = await media.captureClaude(peer,{host:peer.host,sessionId:peer.sessionId!,turnId:'turn',callId:'capture'},{phase:'capture',images:[{
    sourceImageId:'paste', label:'截图', mediaType:'image/png', data:png().toString('base64'),
  }]});
  if (captured.status !== 'captured') throw Error('采集未完成');
  const id = captured.images[0]!.id, assets = [store.media.get(id)!];
  switched = true;
  const duringSwitch = await media.render(peer,endpoint,'claude-mod','正文',assets);
  assert.deepEqual(duringSwitch.remainingRefs,[id]);
  assert.equal(duringSwitch.scopeRevision,undefined);
  current = state; switched = false;
  const admitted = await media.render(peer,endpoint,'claude-mod','正文',assets,wire => ({result:wire}));
  assert.deepEqual(admitted.renderedRefs,[id]);
  assert.ok(admitted.scopeRevision);
  assert.equal(admitted.imageCurrent?.(),true);
  assert.equal(media.recordRejection(peer,admitted.scopeRevision,400,'invalid tool arguments'),false);
  assert.equal(media.rejectExposed(peer,endpoint,'native-turn',{status:415}),false);
  media.exposed(peer,endpoint,'native-turn',[admitted.scopeRevision]);
  const resumed = make();
  assert.equal(resumed.rejectExposed(peer,endpoint,'other-turn',{status:415}),false);
  assert.equal(resumed.rejectExposed(peer,endpoint,'native-turn',{status:415}),true);
  assert.equal(admitted.imageCurrent?.(),false);
  assert.equal(resumed.rejectExposed(peer,endpoint,'native-turn',{status:415}),true);
  assert.equal(resumed.status(peer).rejected_scopes.length,1);
  assert.deepEqual((await resumed.render(peer,endpoint,'claude-mod','正文',assets)).remainingRefs,[id]);
  assert.deepEqual((await resumed.render(peer,endpoint,'mcp','正文',assets)).remainingRefs,[id]);
  current = {...state,model:'claude-sonnet-4-6'};
  assert.deepEqual((await resumed.render(peer,endpoint,'claude-mod','正文',assets)).renderedRefs,[id]);
  assert.deepEqual((await resumed.render(peer,endpoint,'mcp','正文',assets)).renderedRefs,[id]);
  const newEndpoint={...endpoint,epoch:'new-generation'};
  store.deactivate(peer.id,endpoint.epoch);
  store.saveEndpoint(newEndpoint);
  media.exposed(peer,newEndpoint,'native-turn',[admitted.scopeRevision]);
  assert.equal(resumed.rejectExposed(peer,endpoint,'native-turn',{status:422}),false);
  assert.equal(resumed.rejectExposed(peer,newEndpoint,'native-turn',{status:422}),false);
  assert.ok(store.media.get(id),'拒绝只暂停线路，原图片引用仍完整保留');
  const codex = store.endpoint(other.id)!;
  const activeCodex = {sessionId:other.sessionId!, model:'gpt-6.2-sol', providerId:'openai', cliVersion:'0.170.0', config:{}};
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'codex-function',activeCodex,true)).mode,'pixels');
  const astra = {...activeCodex,model:'gpt-6.3-astra',cliVersion:'0.177.2'};
  for(const cliVersion of ['0.177.1','0.177.2-alpha.1'])
    assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',{...astra,cliVersion},true)).mode,'reference');
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',astra,true)).mode,'pixels');
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',{...astra,inputModalities:['text']},true)).mode,'reference');
  const future = {...activeCodex,cliVersion:'0.180.1',configHome:home};
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',future,true)).mode,'pixels');
  await writeFile(path.join(home,'models_cache.json'),JSON.stringify({models:[
    {slug:'future-model',input_modalities:['text','image','audio']},
    {slug:activeCodex.model,input_modalities:['text']},
  ]}),'utf8');
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',future,true)).mode,'reference');
  assert.equal(imageReadGrant(await codexImageEvidence(other,codex,'mcp',{...future,model:'future-model'},true)).mode,'pixels');
  const gateway = await codexImageEvidence(other,codex,'codex-function',{
    ...activeCodex, providerId:'gateway', inputModalities:['text','image'], config:{model_providers:{gateway:{base_url:'https://gateway.test/v1'}}},
  },true);
  assert.ok(gateway);
  assert.equal(imageReadGrant(gateway).mode,'reference');
  assert.equal(imageReadGrant(gateway,{userOptIn:{providerScope:gateway.provider.scope,model:activeCodex.model}}).mode,'pixels');
  const agy = store.register(registration('agy','gemini'));
  const agyEndpoint = store.endpoint(agy.id)!;
  const native = {sessionId:agy.sessionId!,model:'native-api-model',runtimeId:'api-generation',imageCapability:true};
  const nativePixels=imageReadGrant(agyImageEvidence(agy,agyEndpoint,'agy-acp',native,true));
  assert.equal(nativePixels.mode,'pixels');
  assert.equal(imageReadGrant(agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,imageCapability:false},true)).mode,'reference');
  assert.equal(imageReadGrant(agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,inputModalities:['text']},true)).mode,'reference');
  assert.equal(imageReadGrant(agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,sessionId:'former'},true)).mode,'reference');
  const customAgy=agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,configuredBaseUrl:'https://gateway.test/v1'},true);
  assert.equal(imageReadGrant(agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,
    configuredBaseUrl:'https://gateway.test/v1',inputModalities:['text','image']},true)).mode,'pixels');
  assert.ok(customAgy);
  assert.deepEqual(imageReadGrant(customAgy),refGrant);
  assert.equal(imageReadGrant(customAgy,{userOptIn:{providerScope:customAgy.provider.scope,model:native.model}}).mode,'pixels');
  for(const configuredBaseUrl of [null,'https://gateway.test/v1?key=fixture']){
    const unknown=agyImageEvidence(agy,agyEndpoint,'agy-acp',{...native,configuredBaseUrl},true);
    assert.deepEqual(imageReadGrant(unknown),refGrant);
    assert.equal(unknown?.provider.scope,'');
  }
  const changed=agyImageEvidence(agy,{...agyEndpoint,epoch:'new-route'},'agy-acp',native,true);
  if(nativePixels.mode==='pixels')assert.equal(imageReadGrant(changed,{blocked:scope=>scope===nativePixels.scopeRevision}).mode,'pixels');
});
