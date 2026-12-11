import { CLAUDE_RULE_CARRIER_MIN_VERSION, MEMBER_RULES_REVISION, classifyModelFamily } from './member-rules.generated.js';
import { RULE_BLOCK, advanceRuleDisk, apiRows, containsRule, memberRule, retryRuleDisk, rowsAfter, ruleDiskSearch, visibleRules } from './member-rule-history.js';

const PREFIX = 'member-rule-adoption:';
const keyFor = context => PREFIX + context.sessionId;
const states = new WeakMap();
const supportedBuild = version => {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parts) return false;
  const minimum = CLAUDE_RULE_CARRIER_MIN_VERSION.split('.').map(Number);
  for (let index = 0; index < minimum.length; index++) {
    const difference = +parts[index + 1] - minimum[index];
    if (difference) return difference > 0;
  }
  return true;
};

function publish(context, state) {
  const ready = state.supported && state.checked && state.rootEpisode === state.episode && state.observed && state.family === state.proof?.family &&
    !state.pending && !state.uncertain && state.failed !== state.family;
  const gap = !state.supported ? 'unsupported_engine' :
    state.uncertain || state.failed === state.family ? 'delivery_unverified' : undefined;
  const changed = (ready ? MEMBER_RULES_REVISION : undefined) !== context.neutral_rules_revision || gap !== context.neutral_rules_gap?.code;
  if (ready) {
    context.neutral_rules_capability = 1;
    context.neutral_rules_revision = MEMBER_RULES_REVISION;
  } else {
    delete context.neutral_rules_capability;
    delete context.neutral_rules_revision;
  }
  if (gap) context.neutral_rules_gap = { code: gap, ...(state.version ? { version: state.version } : {}) };
  else delete context.neutral_rules_gap;
  return changed;
}

async function load($, context, state) {
  let base;
  try {
    const engine = await $.session.version(), { version } = engine;
    if (typeof version === 'string' && version.length <= 128) state.version = version;
    if (typeof engine.base === 'string') base = engine.base.replace(/-dev$/, '');
  } catch {}
  state.supported = supportedBuild(base ?? state.version);
  if (!state.supported) return;
  try {
    const saved = await $.store.get(keyFor(context));
    if (saved?.revision === MEMBER_RULES_REVISION) {
      state.proof = saved.proof;

      if (saved.carrierState === 1) {
        state.failed = saved.failed;
        state.retried = saved.retried === true;
        state.retryFamily = saved.retryFamily;
        state.retryPending = saved.retryPending === true;
      }
      state.setting = saved.setting;
      if (saved.observed) {
        state.family = saved.family;
        state.observed = true;
      }

      if (saved.pending?.uuid) {
        const candidate = memberRule(saved.pending.family, saved.pending.kind === 'full');
        if (candidate) state.pending = { candidate, uuid: saved.pending.uuid, source: saved.pending.source };
      }
      if (state.retried && !state.pending) state.failed = state.failed ?? state.retryFamily;
    }
  } catch {}
}

async function stateFor($, context) {
  let state = states.get(context);
  if (!state) {
    state = { family: 'unknown', episode: 0, rootEpisode: 0, modelRead: 0, writes: Promise.resolve() };
    states.set(context, state);
    state.loading = load($, context, state);
  }
  await state.loading;
  return state;
}

function save($, context, state) {
  const { proof, pending, failed, family, setting, observed, retried, retryPending, retryFamily } = state;
  const value = { at: Date.now(), revision: MEMBER_RULES_REVISION, carrierState: 1, proof, failed, family, setting, observed, retried, retryPending, retryFamily,
    ...(pending?.uuid ? { pending: { uuid: pending.uuid, source: pending.source, kind: pending.candidate.kind, family: pending.candidate.family } } : {}) };
  const write = state.writes.then(async () => { try { await $.store.set(keyFor(context), value); } catch {} });
  state.writes = write;
  return write;
}

const pruned = new WeakSet();
export function pruneMemberRules($, current) {
  if (pruned.has(current)) return;
  pruned.add(current);
  $.clock.after(0, async () => {
    try {
      const keys = await $.store.keys();
      const stale = keys.filter(key => key.startsWith('room-latch:')).slice(0, 128);
      const cached = keys.filter(key => key.startsWith(PREFIX) && key !== keyFor(current));
      const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
      let excess = cached.length - 1024;
      for (const key of cached.slice(0, 128)) {
        const value = await $.store.get(key);
        if (typeof value?.at !== 'number' || value.at < cutoff || excess > 0) { stale.push(key); excess--; }
      }
      for (const key of stale) await $.store.delete(key);
    } catch {}
  });
}

function included(rows, candidate) {
  return rows.some(row => row.role === 'user' && containsRule(row.content, candidate));
}

function clearDisk(state) {
  state.disk?.timer?.cancel();
  state.disk = undefined;
}

export function disposeMemberRules(context) {
  const state = states.get(context);
  if (!state) return;
  state.episode++;
  clearDisk(state);
}

async function diskBatch($, disk, ranges) {
  try {
    const result = await advanceRuleDisk($, disk.search, ranges);
    if (!disk.restarted && (result.changed || result.grew)) {
      const { full, latest } = disk.search;
      disk.search = result.changed ? ruleDiskSearch(full, latest) : retryRuleDisk(disk.search);
      disk.restarted = true;
      return { pending: true };
    }
    return result;
  } catch {
    disk.search.parts.length = 0;
    return {};
  }
}

function scheduleDisk($, context, state, disk) {
  const episode = state.episode;
  const current = async () => state.disk === disk && state.episode === episode && await $.session.id() === context.sessionId;
  disk.timer = $.clock.after(0, async () => {
    try {
      if (!await current()) return;
      const result = await diskBatch($, disk, 4);
      if (!await current() || state.disk !== disk || state.episode !== episode) return;
      disk.result = result;
      if (result.pending) scheduleDisk($, context, state, disk);
      else {
        await state.verifying?.promise;
        if (!await current()) return;
        const before = context.neutral_rules_revision, gap = context.neutral_rules_gap?.code;
        await verifyHistory($, context, state, true);
        if ((before !== context.neutral_rules_revision || gap !== context.neutral_rules_gap?.code) && await current()) {
          await state.reportRecovery?.();
        }
      }
    } catch {}
  });
}


async function refreshHistory($, context, state, force, diskRetry) {
  const episode = state.episode;
  if (!force && state.checked) {
    if (!state.fence) return;
    const fence = state.fence, later = await rowsAfter($, fence);
    if (state.episode !== episode || state.fence !== fence) return;
    if (later) { state.fence = later.at(-1)?.uuid ?? state.fence; return; }
    state.failed = undefined;
    state.retried = state.retryPending = false;
    state.retryFamily = undefined;
    state.firstTried = false;
    clearDisk(state);
    state.episode++;
    state.checked = false;
    publish(context, state);
  }
  const scope = state.episode, previous = state.proof, previousFence = state.fence;
  const rows = await apiRows($);
  const { full, latest } = visibleRules(rows);
  let proof, after, uncertain = false, awaitingDisk;
  if (previous) {
    const retained = full?.family === previous.fullFamily && await rowsAfter($, previous.fullRow);
    if (retained) {

      if (latest === full || latest === state.pending?.candidate && state.pending.uuid) {
        proof = { ...previous, family: full.family, familyRow: previous.fullRow };
        after = retained;
      } else if (latest?.family === previous.family) {
        after = previous.familyRow === previous.fullRow ? retained : await rowsAfter($, previous.familyRow);
        if (after) proof = previous;
      }
    }
  }
  if (scope !== state.episode || state.proof !== previous || state.fence !== previousFence) return;
  let disk;
  if (!proof && full) {
    disk = state.disk;
    if (disk?.search.full !== full || disk.search.latest !== latest) {
      clearDisk(state);
      disk = state.disk = { search: ruleDiskSearch(full, latest) };
      disk.result = await diskBatch($, disk, 1);
    } else if (diskRetry && !disk.result.pending) {
      disk = state.disk = { search: retryRuleDisk(disk.search) };
      disk.result = await diskBatch($, disk, 1);
    }
    proof = disk.result?.proof;
    uncertain = awaitingDisk = !proof;
  } else {
    clearDisk(state);
    uncertain = !proof && rows.length >= 4096;
  }
  if (proof && !after) {
    after = await rowsAfter($, proof.familyRow);
    if (!after || proof.fullRow !== proof.familyRow && !await rowsAfter($, proof.fullRow)) {
      proof = after = undefined;
      uncertain = awaitingDisk = true;
    }
  }
  const tail = !proof ? await $.session.messages({ last: 1 }) : undefined;
  if (await $.session.id() !== context.sessionId) return;
  if (scope !== state.episode || state.proof !== previous || state.fence !== previousFence) return;
  state.proof = proof;
  state.uncertain = uncertain;
  state.retryDiskAfterTurn = awaitingDisk && state.diskRetryEpisode !== scope;
  state.hadAssistant = rows.some(row => row.role === 'assistant');
  state.checked = true;
  state.fence = after?.at(-1)?.uuid ?? proof?.familyRow ?? (Array.isArray(tail) ? tail.at(-1)?.uuid : undefined);
  if (proof) state.failed = state.failed === proof.family ? undefined : state.failed;
  publish(context, state);
  if (disk?.result?.pending && !disk.timer && state.disk === disk) scheduleDisk($, context, state, disk);
  if (proof && proof !== previous) await save($, context, state);
}

async function verifyHistory($, context, state, force, diskRetry) {
  if (state.verifying?.episode === state.episode) return state.verifying.promise;
  const check = { episode: state.episode };
  state.verifying = check;
  check.promise = (async () => {
    const { proof, fence } = state;
    try { await refreshHistory($, context, state, force, diskRetry); }
    catch {
      if (state.verifying === check && state.episode === check.episode && state.proof === proof && state.fence === fence) {
        state.checked = false;
        state.uncertain = true;
      }
    }
    return publish(context, state);
  })();
  try { return await check.promise; }
  finally { if (state.verifying === check) state.verifying = undefined; }
}

export async function checkIdleMemberRules($, context) {
  const state = await stateFor($, context);
  if (state.supported && (!state.checked || state.proof && state.fence)) await verifyHistory($, context, state, false);
}


export async function observeMemberRulesModel($, context, knownModel, resolved = false, reportRecovery) {
  const before = context.neutral_rules_revision, gap = context.neutral_rules_gap?.code;
  const state = await stateFor($, context);
  if (!state.supported) return publish(context, state);
  if (reportRecovery) state.reportRecovery = reportRecovery;
  const serial = ++state.modelRead;
  let model = knownModel;
  let modelChanged = false;
  if (model === undefined) try { model = await $.session.model(); } catch {}
  if (state.modelRead === serial && typeof model === 'string' && model.trim()) {
    if (resolved || (!['default', 'auto'].includes(model.trim().toLowerCase()) && model !== state.setting)) {
      if (!resolved) state.setting = model;
      const family = classifyModelFamily(model);
      modelChanged = !state.observed || state.family !== family;
      state.family = family;
      state.observed = true;
    }
  }
  if (!state.checked && state.episode === 0) await verifyHistory($, context, state, false);
  publish(context, state);
  if (modelChanged && (state.proof || state.failed)) await save($, context, state);
  return before !== context.neutral_rules_revision || gap !== context.neutral_rules_gap?.code;
}

export async function observeComposedMemberModel($, context, model) {
  const state = await stateFor($, context);
  if (!state.observed && typeof model === 'string' && !['default', 'auto'].includes(model.trim().toLowerCase())) {
    await observeMemberRulesModel($, context, model, true);
  }
}

function reserve(state, source, turnId) {
  const candidate = memberRule(state.family, !state.proof);
  const pending = { candidate, source, turnId, text: candidate.text, retry: state.retryPending, awaitingInput: source === 'input' };
  if (state.retryPending) {
    state.retryPending = false;
    state.retried = true;
    state.retryFamily = state.family;
  }
  state.pending = pending;
  return pending;
}

export async function prepareFirstMemberRules($, context) {
  const state = await stateFor($, context);
  if (!state.supported) return undefined;
  await observeMemberRulesModel($, context);
  if (!state.checked) await verifyHistory($, context, state, false);
  if (state.pending?.source === 'first' && !state.pending.uuid) return { name: RULE_BLOCK, text: state.pending.text };
  if (state.pending || state.proof || state.firstTried || state.retryPending || state.uncertain || state.failed === state.family ||
    state.hadAssistant && state.episode === 0) return undefined;
  return { name: RULE_BLOCK, text: reserve(state, 'first').text };
}

async function prepareLive($, context, source, turnId) {
  const state = await stateFor($, context);
  if (!state.supported || source === 'tool' && (!turnId || state.recoveryTurn !== turnId)) return undefined;
  await observeMemberRulesModel($, context);
  if (state.pending) return undefined;
  await verifyHistory($, context, state, state.retryPending);
  if (state.retryPending && state.proof?.family === state.family) {
    state.retryPending = false;
    await save($, context, state);
  }

  if (!state.observed || !state.checked || state.pending || state.disk?.result?.pending && !state.disk.allowCarrier ||
    state.failed === state.family || state.proof?.family === state.family) return undefined;
  const pending = reserve(state, source, turnId);
  if (pending.retry) await save($, context, state);
  return state.pending === pending ? pending : undefined;
}

export async function prepareInputMemberRules($, context) {
  return prepareLive($, context, 'input');
}

export async function prepareToolMemberRules($, context, turnId) {
  return prepareLive($, context, 'tool', turnId);
}

export async function rejectMemberRuleCarrier($, context, pending) {
  const state = await stateFor($, context);
  if (state.pending !== pending || pending.uuid) return;
  state.pending = undefined;
  if (pending.retry) {
    state.retryPending = true;
    state.retried = false;
    state.retryFamily = undefined;
    await save($, context, state);
  }
  publish(context, state);
}

async function settleAbsentCarrier($, context, state, pending) {
  try {
    const rows = await apiRows($);
    if (state.pending !== pending || pending.uuid) return;
    state.pending = undefined;
    if (included(rows, pending.candidate)) {
      state.checked = false;
      await verifyHistory($, context, state, true);
      if (state.proof?.family !== pending.candidate.family) {
        if (state.retried) state.failed = pending.candidate.family;
        else state.retryPending = true;
      }
    } else if (state.retried) state.failed = pending.candidate.family;
    else state.retryPending = true;
    await save($, context, state);
  } catch {
    if (state.pending === pending) pending.inconclusive = false;
  }
}

export async function settleMemberRuleInput($, context, pending) {
  const state = await stateFor($, context);
  if (state.pending !== pending) return;
  pending.awaitingInput = false;
  if (!pending.uuid && pending.completedTurn === pending.absentIn && pending.absentIn) {
    await settleAbsentCarrier($, context, state, pending);
  }
}

export async function recordMemberRulesRow($, context, event, result) {
  if (event.agentId || typeof result?.uuid !== 'string') return;
  const source = event.door === 'attachment' && event.origin?.kind === 'engine' ? 'first' :
    event.door === 'hook-context' && event.origin?.kind === 'plugin' ?
      ({ 'prompt.submit': 'input', 'tool.call': 'tool' })[event.origin.event] : undefined;
  if (!source) return;
  const state = await stateFor($, context), pending = state.pending;
  if (pending?.source !== source || pending.uuid || !containsRule(result.message?.content, pending.candidate)) return;
  if (await $.session.id() !== context.sessionId || state.pending !== pending || pending.uuid) return;
  pending.uuid = result.uuid;
  await save($, context, state);
}

export async function confirmMemberRulesStep($, context, event) {
  const before = context.neutral_rules_revision, gap = context.neutral_rules_gap?.code;
  const state = await stateFor($, context);
  await observeMemberRulesModel($, context, event.model, true);
  if (!state.supported) return gap !== context.neutral_rules_gap?.code;

  if (state.rootEpisode !== state.episode) await verifyHistory($, context, state, true);
  const pending = state.pending, episode = state.episode;
  if (pending && (!pending.inconclusive || pending.uuid)) {
    try {
      const rows = await apiRows($), bodyEntered = included(rows, pending.candidate);
      const after = pending.uuid && await rowsAfter($, pending.uuid);
      if (episode === state.episode && state.pending === pending) {
        if (bodyEntered && after && (pending.candidate.kind === 'full' || state.proof)) {
          const proof = state.proof, { kind, family } = pending.candidate;
          state.proof = { family, familyRow: pending.uuid, fullFamily: kind === 'full' ? family : proof.fullFamily,
            fullRow: kind === 'full' ? pending.uuid : proof.fullRow };
          state.fence = after.at(-1)?.uuid ?? pending.uuid;
          state.checked = true;
          state.failed = undefined;
          state.uncertain = false;
          state.pending = undefined;
          state.retryDiskAfterTurn = false;
          clearDisk(state);
          await save($, context, state);
        } else if (bodyEntered) {
          state.pending = undefined;
          state.checked = false;
          await verifyHistory($, context, state, true);
          if (state.proof?.family !== pending.candidate.family) {
            if (state.retried) state.failed = pending.candidate.family;
            else state.retryPending = true;
          }
          await save($, context, state);
        } else if (pending.source === 'first' && !pending.uuid) {

          state.pending = undefined;
          state.firstTried = true;
          await verifyHistory($, context, state, true);
        } else if (pending.uuid) {
          const first = pending.missingStep;
          if (!first) pending.missingStep = { turnId: event.turnId, index: event.index };
          else if (first.turnId !== event.turnId || first.index !== event.index) {

            state.pending = undefined;
            state.failed = pending.candidate.family;
            await save($, context, state);
          }
        } else {

          pending.absentIn = event.turnId;
          pending.inconclusive = true;
        }
      }
    } catch {                                  }
  } else if (event.index === 0 || !state.checked) await verifyHistory($, context, state, false);
  if (state.checked) state.rootEpisode = state.episode;
  publish(context, state);
  return before !== context.neutral_rules_revision || gap !== context.neutral_rules_gap?.code;
}

export async function finishMemberRulesTurn($, context, turnId) {
  const before = context.neutral_rules_revision, gap = context.neutral_rules_gap?.code;
  const state = await stateFor($, context), pending = state.pending;
  if (pending && !pending.uuid && turnId && (pending.absentIn === turnId || pending.source === 'tool' && pending.turnId === turnId)) {
    pending.completedTurn = turnId;
    if (!pending.awaitingInput) await settleAbsentCarrier($, context, state, pending);
  }
  if (pending?.uuid) try {
    if (!await rowsAfter($, pending.uuid) && state.pending === pending) {
      const rows = await apiRows($);
      if (state.pending === pending) {
        state.pending = undefined;
        state.failed = undefined;
        if (included(rows, pending.candidate)) await verifyHistory($, context, state, true);
        await save($, context, state);
      }
    }
  } catch {}
  if (state.disk?.result?.pending) {

    state.disk.allowCarrier = true;
  } else if (state.retryDiskAfterTurn) {

    state.retryDiskAfterTurn = false;
    state.diskRetryEpisode = state.episode;
    await verifyHistory($, context, state, true, true);
  }
  publish(context, state);
  return before !== context.neutral_rules_revision || gap !== context.neutral_rules_gap?.code;
}

export async function compactMemberRules($, context, autoTurn) {
  const state = await stateFor($, context);
  if (!state.supported) return false;
  state.episode++;
  state.checked = state.firstTried = state.uncertain = false;
  clearDisk(state);
  state.retryDiskAfterTurn = false;
  state.retried = state.retryPending = false;
  state.retryFamily = undefined;
  state.fence = state.failed = state.pending = undefined;
  state.recoveryTurn = autoTurn;
  return publish(context, state);
}
