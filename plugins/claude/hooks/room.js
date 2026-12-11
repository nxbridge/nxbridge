import { call, captureContext } from './mod-control.js';
import { debugLog } from './errors.js';







export function createRoom() {
  return { caps: undefined, roster: undefined, nextRefreshAt: 0, refreshing: undefined, pruned: false, uploads: new Map(), failedUploads: new Set() };
}




const capabilitiesOf = value => value && typeof value === 'object' && value.capabilities && typeof value.capabilities === 'object' && !Array.isArray(value.capabilities) ? value.capabilities : undefined;
export function observeCapabilities(room, value, authoritative = false) {
  const caps = capabilitiesOf(value);
  if (caps) room.caps = { room: caps.room === true, images: caps.images === true, imageLimits: imageLimitsOf(caps.imageLimits) };
  else if (authoritative) room.caps = { room: false, images: false };
}
export const roomEnabled = room => room.caps?.room === true;
export const roomPending = room => room.caps === undefined;
export const imagesEnabled = room => room.caps?.images === true;


const LEGACY = 'nxbridge:codex';

export function parseAddress(value) {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim(), match = /^nxbridge\s*:([\s\S]*)$/i.exec(raw);
  if (!match) return undefined;
  const body = match[1], hash = body.indexOf('#');
  const head = (hash < 0 ? body : body.slice(0, hash)).trim(), suffix = hash < 0 ? '' : body.slice(hash + 1).trim();
  const names = head.split(',').map(name => name.trim()).filter(Boolean);
  if (!names.length) return { raw, invalid: true };
  const reply = suffix ? { inReplyTo: suffix } : {};
  if (names.length === 1 && /^(all|op)$/i.test(names[0])) return { raw, to: names[0].toLowerCase(), ...reply, legacy: false };
  return { raw, to: names, ...reply, legacy: names.length === 1 && names[0].toLowerCase() === 'codex' && !suffix };
}


export function parseMarkers(message, { room = false, images = false } = {}) {
  const found = { message, reply: false, close: false, images: [] };
  if (typeof message !== 'string') return found;
  let rest = message, matched = false;
  for (;;) {
    const mark = /^\s*\[(reply(?::([^\]\r\n]*))?|resolves:([^\]\r\n]*)|close|img:([^\]\s]+))\]/i.exec(rest);
    if (!mark) break;
    const kind = mark[1].toLowerCase();
    const list = mark[2] ?? mark[3];
    if (kind === 'close' || list !== undefined ? !room : kind !== 'reply' && !images) break;
    if (list !== undefined) {
      const values = list.split(',').map(value => value.trim()).filter(Boolean);
      if (!values.length) return { ...found, emptyMarker: mark[2] !== undefined ? 'reply' : 'resolves' };
      if (mark[2] !== undefined) {
        found.reply = true;
        (found.required ??= []).push(...values);
      } else (found.resolves ??= []).push(...values);
    }
    else if(kind==='reply')found.reply=true;
    else if(kind==='close')found.close=true;
    else found.images.push(mark[4]);
    rest = rest.slice(mark[0].length); matched = true;
  }
  if (matched) found.message = rest.replace(/^\s+/, '');
  return found;
}

export function bridgeAddress(room, value) {
  if (typeof value !== 'string') return false;
  if (value.trim().toLowerCase() === LEGACY) return true;
  if (!roomEnabled(room) || value.trim().toLowerCase() === 'nxbridge:claude') return false;
  const address = parseAddress(value);
  return !!address && !address.invalid;
}



export function roomSendFields(address, markers) {
  return {
    ...(address?.to !== undefined ? { to: address.to } : {}),
    ...(address?.inReplyTo !== undefined ? { in_reply_to: address.inReplyTo } : {}),
    ...(markers?.close ? { close_topic: true } : {}),
    ...(markers?.resolves ? { resolves: markers.resolves } : {}),
    ...(markers?.required ? { required_responders: markers.required } : {}),
    ...(markers?.images?.length ? { image_refs: markers.images } : {}),
  };
}

export const roomSendText = response => typeof response?.model_text === 'string' && response.model_text.trim() ? response.model_text : undefined;



export function roomStatusView(response) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.members)) return undefined;
  const lines = Array.isArray(response.lines) ? response.lines.filter(line => typeof line === 'string' && line.trim()) : [];
  const members = response.members.filter(member => member && typeof member.member_id === 'string' && member.member_id)
    .map(member => ({ id: member.member_id, label: typeof member.label === 'string' && member.label.trim() ? member.label.trim() : member.member_id }));
  return { size: response.members.length, lines, roomId: typeof response.room_id === 'string' && response.room_id ? response.room_id : undefined, members,
    kind: typeof response.room?.kind === 'string' ? response.room.kind : undefined };
}

export const canonicalRoom = view => !!view && view.kind === 'room' && view.size >= 2;
const showsRoster = view => !!view && (canonicalRoom(view) || view.size >= 3);

export const rosterLines = view => showsRoster(view) ? view.lines : [];


const ROSTER_MS = 120_000;

export const rosterSize = room => room.roster ? room.roster.view.size : undefined;

export function refreshRoster($, room) {
  if (room.refreshing) return room.refreshing;
  room.nextRefreshAt = Date.now() + ROSTER_MS;
  room.refreshing = (async () => {
    try {
      const context = await captureContext($), response = await call($, 'room-status', { context });
      observeCapabilities(room, response);
      const view = roomStatusView(response);
      if (view && await captureContext($) === context) { room.roster = { view, at: Date.now() }; try { await noticeJoins($, room, context, view); } catch (error) { debugLog($, 'room joins', error); } }
      return view;
    } finally { room.refreshing = undefined; }
  })();
  return room.refreshing;
}

const LIST_WAIT_MS = 2_000;
export async function currentRoster($, room) {
  if (room.roster && Date.now() - room.roster.at < ROSTER_MS || room.refreshing) return room.roster?.view;
  const own = refreshRoster($, room).catch(() => room.roster?.view), stop = new AbortController();
  try { return await Promise.race([own, $.clock.sleep(LIST_WAIT_MS, { signal: stop.signal }).then(() => room.roster?.view, () => room.roster?.view)]); }
  finally { stop.abort(); }
}

export async function tickRoster($, room) {
  if (!roomEnabled(room) || room.refreshing || Date.now() < room.nextRefreshAt) return;
  try { await refreshRoster($, room); } catch (error) { debugLog($, 'room roster', error); }
}

const MEMBER_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
function schedulePrune($, room) {
  if (room.pruned) return;
  room.pruned = true;
  $.clock.after(0, async () => { await prune($); });
}
async function prune($) {
  try {
    const now = Date.now(), keys = await $.store.keys(), alive = [];
    for (const key of keys.filter(key => key.startsWith(MEMBER_PREFIX))) {
      let value; try { value = await $.store.get(key); } catch { continue; }
      if (!value || typeof value.at !== 'number' || now - value.at > MEMBER_MAX_AGE) await $.store.delete(key);
      else alive.push([key, value.at]);
    }
    alive.sort((a, b) => a[1] - b[1]);
    for (const [key] of alive.slice(0, Math.max(0, alive.length - MEMBER_CAP))) await $.store.delete(key);
  } catch (error) { debugLog($, 'room member prune', error); }
}






const MEMBER_PREFIX = 'room-member:', MEMBER_CAP = 2048;
async function noticeJoins($, room, context, view) {
  if (!view.members.length) return;
  const scope = context.sessionId, key = member => MEMBER_PREFIX + scope + ':' + (view.roomId ?? 'pair') + ':' + member.id;
  const stored = async member => { try { return !!await $.store.get(key(member)); } catch { return undefined; } };
  const remember = async member => { try { await $.store.set(key(member), { at: Date.now() }); schedulePrune($, room); } catch (error) { debugLog($, 'room member', error); } };
  const toast = member => { if (showsRoster(view)) $.ui.toast(`${member.label} 已加入这个房间`); };
  if (room.joinScope !== scope) {
    room.joinScope = scope; room.joinSeen = new Set(view.members.map(member => member.id));
    const known = []; for (const member of view.members) known.push(await stored(member));
    const seenBefore = known.some(value => value === true);
    for (const [index, member] of view.members.entries()) { if (seenBefore && known[index] === false) toast(member); await remember(member); }
    return;
  }
  for (const member of view.members) {
    if (room.joinSeen.has(member.id)) continue;
    room.joinSeen.add(member.id);
    if (await stored(member) !== true) toast(member);
    await remember(member);
  }
}





const DEFAULT_IMAGE_LIMITS = { perImage: 32 * 1024 * 1024, total: 32 * 1024 * 1024, count: 8 };
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
function imageLimitsOf(value) {
  if (!value || typeof value !== 'object') return undefined;
  const limits = { perImage: positive(value.per_image_bytes), total: positive(value.total_bytes), count: positive(value.count) };
  return Object.values(limits).some(item => item !== undefined) ? limits : undefined;
}
export const imageLimits = room => ({ perImage: room.caps?.imageLimits?.perImage ?? DEFAULT_IMAGE_LIMITS.perImage, total: room.caps?.imageLimits?.total ?? DEFAULT_IMAGE_LIMITS.total, count: room.caps?.imageLimits?.count ?? DEFAULT_IMAGE_LIMITS.count });
const UPLOAD_WAIT_MS = 4_000, MEDIA_SLICE_MIN = 1024 * 1024;

const CAPTURE_MAX_CHARS = 1_500_000, CHUNK_BYTES = 1_048_575;
const decodedBytes = base64 => Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);

async function readImage($, item, perImage, budget) {
  const parts = []; let offset, mediaType, size = 0;
  for (let slice = 0, slices = Math.ceil(perImage / MEDIA_SLICE_MIN) + 1; slice < slices; slice++) {
    const media = await $.prompt.media(offset === undefined ? { id: item.id } : { id: item.id, offset });
    if (!media || media.deny !== undefined || media.unreadable !== undefined || typeof media.base64 !== 'string') return undefined;
    if (typeof media.size === 'number' && (media.size > perImage || media.size > budget)) return undefined;
    parts.push(media.base64); mediaType = media.mediaType; size += decodedBytes(media.base64);
    if (size > perImage || size > budget) return undefined;
    if (media.next === undefined) return { mediaType: typeof mediaType === 'string' && mediaType ? mediaType : item.mediaType ?? 'image/png', data: parts.join(''), size };
    if (!(media.next > (offset ?? 0))) return undefined;
    offset = media.next;
  }
  return undefined;
}
const newId = taken => { for (;;) { const id = [...crypto.getRandomValues(new Uint8Array(4))].map(byte => byte.toString(16).padStart(2, '0')).join(''); if (!taken.has(id)) return id; } };

export const pasteLine = images => `[nxbridge images: ${images.map(image => `img:${image.sourceImageId}${image.filename ? ' (' + image.filename + ')' : ''}`).join(', ')}; forward w/ [img:<ref>]]`;


export async function captureImages($, room, e) {
  if (!imagesEnabled(room) || e.agentId || !Array.isArray(e.attachments)) return { e };
  const limits = imageLimits(room);
  const items = e.attachments.filter(item => item?.type === 'image' && typeof item.id === 'string' && item.id).slice(0, limits.count);
  if (!items.length) return { e };
  try {
    const images = [], taken = new Set(room.uploads.keys());
    let budget = limits.total;
    for (const item of items) {
      const image = await readImage($, item, limits.perImage, budget);
      if (!image) continue;
      budget -= image.size;
      const sourceImageId = newId(taken), filename = typeof item.filename === 'string' && item.filename ? item.filename : undefined;
      taken.add(sourceImageId);
      images.push({ sourceImageId, label: filename ?? `image ${images.length + 1}`, ...(filename ? { filename } : {}), mediaType: image.mediaType, data: image.data, size: image.size });
    }
    return images.length ? { e: { ...e, context: [...(e.context ?? []), pasteLine(images)] }, images } : { e };
  } catch (error) { debugLog($, 'image capture', error); return { e }; }
}


const ALREADY = 'already_captured';
const alreadyCaptured = value => value?.status === ALREADY || value?.code === ALREADY;
async function startUpload($, input) {
  try { return await call($, 'image-capture', input); } catch (error) { if (alreadyCaptured(error)) return { status: ALREADY }; throw error; }
}
async function uploadImage($, context, image) {
  const base = { context, ...(image.turnId ? { turn_id: image.turnId } : {}) }, meta = { sourceImageId: image.sourceImageId, label: image.label, mediaType: image.mediaType };
  if (image.data.length <= CAPTURE_MAX_CHARS) { await startUpload($, { ...base, phase: 'capture', images: [{ ...meta, data: image.data }] }); return; }
  const begun = await startUpload($, { ...base, phase: 'begin', images: [{ ...meta, byteLength: image.size }] });
  if (alreadyCaptured(begun)) return;
  const uploadId = begun?.uploadId;
  if (typeof uploadId !== 'string' || !uploadId) throw Error('image upload: no uploadId');
  for (let offset = 0; offset < image.size;) {
    const data = image.data.slice(offset / 3 * 4, (offset + CHUNK_BYTES) / 3 * 4);
    const next = (await call($, 'image-capture', { ...base, phase: 'chunk', uploadId, imageIndex: 0, offset, data }))?.nextOffset;
    if (!Number.isSafeInteger(next) || next <= offset || next % 3 && next !== image.size) throw Error('image upload: bad nextOffset');
    offset = next;
  }
  await call($, 'image-capture', { ...base, phase: 'finish', uploadId });
}

const FAILED_LIMIT = 64, RETRY_DELAY_MS = 2_500;

function pending(room, ref) {
  const existing = room.uploading?.get(ref);
  if (existing) return existing;
  let resolve; const promise = new Promise(settle => { resolve = settle; });
  room.uploading ??= new Map(); const entry = { promise, resolve }; room.uploading.set(ref, entry); room.uploads.set(ref, promise);
  return entry;
}
function finish(room, ref, failed) {
  if (failed) { room.failedUploads.add(ref); if (room.failedUploads.size > FAILED_LIMIT) room.failedUploads.delete(room.failedUploads.values().next().value); }
  room.uploads.delete(ref); const entry = room.uploading?.get(ref); room.uploading?.delete(ref); entry?.resolve();
}
export function holdUploads(room, images) { for (const image of images) pending(room, image.sourceImageId); }

export function dropUploads(room, images, failed) { for (const image of images) finish(room, image.sourceImageId, failed); }
export function uploadImages($, room, context, images) {
  for (const image of images) pending(room, image.sourceImageId);
  $.clock.after(0, async () => {
    for (const image of images) {
      let uploaded = false;
      for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {

        if (attempt) try { await $.clock.sleep(RETRY_DELAY_MS); } catch {}
        try { await uploadImage($, context, image); uploaded = true; } catch (error) { debugLog($, 'image upload', error); }
      }
      finish(room, image.sourceImageId, !uploaded);
    }
  });
}

const UPLOAD_MARGIN_MS = 3_000;
export async function awaitUploads($, room, refs, remainingMs) {
  const pending = refs.map(ref => room.uploads.get(ref)).filter(Boolean);
  const wait = Math.min(UPLOAD_WAIT_MS, (Number.isFinite(remainingMs) ? remainingMs : Infinity) - UPLOAD_MARGIN_MS);
  if (!pending.length || wait <= 0) return;
  const stop = new AbortController();
  try { await Promise.race([Promise.all(pending), $.clock.sleep(wait, { signal: stop.signal }).catch(() => {})]); }
  finally { stop.abort(); }
}

export const failedUploadText = refs => `not sent: image ${refs.map(ref => 'img:' + ref).join(', ')} failed to upload; ask the user to paste it again`;
export const failedUploads = (room, refs) => refs.filter(ref => room.failedUploads.has(ref));

export const pendingUploadText = refs => `not sent: image ${refs.map(ref => 'img:' + ref).join(', ')} still uploading; resend in a few seconds`;
export const pendingUploads = (room, refs) => refs.filter(ref => room.uploads.has(ref));
