import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyAdapter } from '../hosts/agy/adapter.js';
import { AGY_CONTEXT_TARGET } from '../hosts/agy/context-policy.js';
import { capabilitiesOf, offersCompact, profileOptions, contextUsage } from '../hosts/agy/protocol.js';
import { AgyRpcError, openAgyStdio, rpcObject, type AgyInbound } from '../hosts/agy/stdio.js';
import { AgyRoomRuntime, agyExecutable } from '../broker/rooms/agy-runtime.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { ensureHome } from '../ipc/home.js';
import { listenBroker } from '../ipc/ipc.js';
import { Store } from '../storage/store.js';
import { registration } from '../tests/support/registration.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import type { Endpoint, Peer } from '../types.js';

const execFileAsync = promisify(execFile);

function resolveAgyBinary(): string | undefined {
  const override = process.env.NXBRIDGE_TEST_AGY_BINARY;
  if (override && path.isAbsolute(override) && existsSync(override)) return override;
  try {
    return agyExecutable(DEFAULT_CONFIG);
  } catch {
    const fallback = process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : path.join(homedir(), '.local', 'bin', 'agy');
    return existsSync(fallback) ? fallback : undefined;
  }
}

function isolatedEnv(root: string, includeAuthHome: boolean): { env: NodeJS.ProcessEnv; fakeHome: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };

  for (const key of Object.keys(env)) {
    if (/^(?:NXBRIDGE_|CLAUDECODE|CLAUDE_CODE_|CODEX_)/i.test(key)) delete env[key];
  }
  if (!includeAuthHome) {
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
  }

  const fakeHome = path.join(root, includeAuthHome ? 'auth-home' : 'empty-home');
  mkdirSync(fakeHome, { recursive: true });
  env.HOME = fakeHome;
  if (process.platform === 'win32') {
    const appData = path.join(fakeHome, 'AppData', 'Roaming');
    const localAppData = path.join(fakeHome, 'AppData', 'Local');
    mkdirSync(appData, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    env.USERPROFILE = fakeHome;
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
  } else {
    const xdgConfig = path.join(fakeHome, '.config');
    const xdgState = path.join(fakeHome, '.local', 'state');
    mkdirSync(xdgConfig, { recursive: true });
    mkdirSync(xdgState, { recursive: true });
    env.XDG_CONFIG_HOME = xdgConfig;
    env.XDG_STATE_HOME = xdgState;
  }
  return { env, fakeHome };
}

interface ConfigFileStamp { sha256: string; mtimeMs: number }

function snapshotAgyUserConfig(userHome = homedir()): Record<string, ConfigFileStamp> {
  const result: Record<string, ConfigFileStamp> = {};
  const recordFile = (file: string, key: string) => {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) return;
      const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
      result[key] = { sha256: hash, mtimeMs: stat.mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  const walk = (dir: string, prefix: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) recordFile(full, rel);
    }
  };
  walk(path.join(userHome, '.gemini', 'config'), '.gemini/config');
  for (const name of ['settings.json', 'jetski_state.pbtxt', 'history.jsonl']) {
    recordFile(path.join(userHome, '.gemini', 'antigravity-cli', name), `.gemini/antigravity-cli/${name}`);
  }
  return result;
}

const ALLOWED_AGY_BRAIN_DIRS = new Set([
  '.user_uploaded',
  'scratch',
  '.system_generated',
  '.system_generated/logs',
  '.system_generated/logs/chunks',
  '.system_generated/logs/chunks/transcript',
  '.system_generated/logs/chunks/transcript_full',
]);
const ALLOWED_AGY_BRAIN_FILE = /^\.system_generated\/logs\/(?:transcript(?:_full)?\.jsonl|chunks\/(?:transcript|transcript_full)\/\d{8}\.jsonl)$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function removeTestBrainDir(id: string, userHome = homedir()): void {
  assert.match(id, UUID_PATTERN, `refusing brain cleanup for non-UUID id: ${id}`);
  const root = path.join(userHome, '.gemini', 'antigravity-cli', 'brain', id);
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  assert.equal(rootStat.isDirectory() && !rootStat.isSymbolicLink(), true, `unexpected non-directory brain path: ${root}`);
  const files: string[] = [];
  const dirs: string[] = [];
  const unexpected: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const nextAbs = path.join(abs, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = lstatSync(nextAbs);
      if (stat.isSymbolicLink()) {
        unexpected.push(`symlink:${nextRel}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (!ALLOWED_AGY_BRAIN_DIRS.has(nextRel)) {
          unexpected.push(`dir:${nextRel}`);
          continue;
        }
        dirs.push(nextAbs);
        walk(nextAbs, nextRel);
      } else if (stat.isFile()) {
        if (!ALLOWED_AGY_BRAIN_FILE.test(nextRel)) {
          unexpected.push(`file:${nextRel}`);
          continue;
        }
        files.push(nextAbs);
      } else {
        unexpected.push(`other:${nextRel}`);
      }
    }
  };
  walk(root, '');

  assert.deepEqual(unexpected, [], `unexpected entries in brain/${id}; left untouched: ${unexpected.join(', ')}`);
  for (const file of files) unlinkSync(file);
  for (const dir of dirs.reverse()) rmdirSync(dir);
  rmdirSync(root);
}

async function deleteTestConversations(
  executable: string,
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  targetHome: string,
  verifyAbsent: boolean,
): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return;
  for (const id of unique) {
    assert.match(id, UUID_PATTERN, `refusing conversations clean for non-UUID id: ${id}`);
  }
  try {

    await execFileAsync(executable, ['conversations', 'clean', '--dry-run', ...unique], {
      cwd, env, timeout: 15000, windowsHide: true,
    });
    await execFileAsync(executable, ['conversations', 'clean', '--yes', ...unique], {
      cwd, env, timeout: 15000, windowsHide: true,
    });
  } catch (error) {
    if (verifyAbsent) throw error;
    return;
  }
  if (!verifyAbsent) return;
  const { stdout } = await execFileAsync(executable, ['conversations', 'list', '--limit', '0'], {
    cwd, env, timeout: 15000, windowsHide: true,
  });
  for (const id of unique) {
    assert.equal(stdout.includes(id), false, `expected test conversation ${id} to be deleted`);
    removeTestBrainDir(id, targetHome);
  }
}

function makePeerAndEndpoint(memberId: string, cwd: string, sessionId: string, generation: string): { peer: Peer; endpoint: Endpoint } {
  const now = Date.now();
  const peer: Peer = {
    id: memberId, host: 'agy', kind: 'root', parentId: null, owner: 'nxbridge', cwd, name: 'Gemini',
    sessionId, state: 'ready', enabled: true, permission: 'bypass', updatedAt: now,
  };
  const endpoint: Endpoint = {
    peerId: memberId, mode: 'agy-acp', address: 'acp:' + sessionId, epoch: generation,
    runtimeId: generation, pid: null, procStart: null, active: true, seenAt: now,
  };
  return { peer, endpoint };
}

test('AGY 真实二进制：隔离 HOME 下 ACP v1 握手、能力协商与权限参数核验（零模型请求）', async t => {
  const executable = resolveAgyBinary();
  if (!executable) { t.skip('未安装 agy 二进制，跳过真实 AGY 原生测试'); return; }

  const tmp = temporaryDirectory(process.platform === 'win32' ? undefined : '/tmp');
  const nxhome = path.join(tmp.directory, 'bridge');
  const workspace = path.join(tmp.directory, 'workspace');
  mkdirSync(workspace, { recursive: true });
  await ensureHome(nxhome);
  const { env, fakeHome } = isolatedEnv(tmp.directory, false);
  const createdSessions: string[] = [];
  let wire: Awaited<ReturnType<typeof openAgyStdio>> | undefined;

  t.after(async () => {
    await wire?.close().catch(() => {});
    await deleteTestConversations(executable, createdSessions, env, workspace, fakeHome, false);
    await tmp.cleanup();
  });

  wire = await openAgyStdio({ executable, cwd: workspace, env, home: nxhome });


  assert.equal(wire.permission, 'bypass');

  const initCall = wire.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'nxbridge-native-test', version: '0.1.2' },
  }, 30000);
  await initCall.written;
  const hello = await initCall.response;
  const caps = capabilitiesOf(hello);
  assert.equal(caps.protocolVersion, 1);
  assert.ok(caps.agentVersion && caps.agentVersion.length > 0, 'expected non-empty agentInfo.version');
  assert.equal(caps.resumeSession || caps.loadSession, true, 'expected persistent session resume/load capability');
  assert.equal(caps.closeSession, true, 'expected session/close capability');



  const newCall = wire.request('session/new', { cwd: workspace, mcpServers: [] }, 30000);
  await newCall.written;
  try {
    const created = rpcObject(await newCall.response);
    assert.ok(typeof created?.sessionId === 'string' && created.sessionId.length > 0);
    createdSessions.push(created.sessionId);
    const closeCall = wire.request('session/close', { sessionId: created.sessionId }, 30000);
    await closeCall.written;
    await closeCall.response;
  } catch (error) {
    assert.ok(error instanceof AgyRpcError, `expected AgyRpcError on unauthenticated session/new, got: ${String(error)}`);
    assert.equal(error.code, 'agy_login_required');
  }
});

test('AGY 真实二进制：适配器创建/模型配置与回退/关闭并恢复原会话（零模型请求）', async t => {
  const executable = resolveAgyBinary();
  if (!executable) { t.skip('未安装 agy 二进制，跳过真实 AGY 原生测试'); return; }

  const tmp = temporaryDirectory(process.platform === 'win32' ? undefined : '/tmp');
  const nxhome = path.join(tmp.directory, 'bridge');
  const workspace = path.join(tmp.directory, 'workspace');
  mkdirSync(workspace, { recursive: true });
  await ensureHome(nxhome);
  const { env, fakeHome } = isolatedEnv(tmp.directory, true);
  const configBefore = snapshotAgyUserConfig();
  const createdSessions: string[] = [];
  let activeRoute: Awaited<ReturnType<AgyAdapter['openOwned']>>['route'] | undefined;

  let observedConfigOptions: ReturnType<typeof profileOptions>;
  const adapter = new AgyAdapter(nxhome, {}, async launch => {
    const wire = await openAgyStdio(launch);
    const origRequest = wire.request.bind(wire);
    wire.request = (method, params, timeout, onResponse) => origRequest(method, params, timeout, result => {
      if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
        const opts = profileOptions(rpcObject(result)?.configOptions);
        if (opts?.length) observedConfigOptions = opts;
      }
      onResponse?.(result);
    });
    return wire;
  });
  t.after(async () => {
    if (activeRoute) await adapter.disconnectOwned(activeRoute).catch(() => {});
    adapter.close();
    await deleteTestConversations(executable, createdSessions, env, workspace, fakeHome, true);
    await tmp.cleanup();
    assert.deepEqual(snapshotAgyUserConfig(), configBefore, 'user agy config/settings must remain unchanged');
  });

  const scope = { roomId: 'room-' + randomUUID(), membershipId: 'mem-' + randomUUID(), memberId: 'agy-' + randomUUID() };
  let opened;
  try {
    opened = await adapter.openOwned({ scope, intent: 'create', cwd: workspace, executable, env, mcpServers: [] });
  } catch (error) {
    if (error instanceof AgyRpcError && error.code === 'agy_login_required') {
      t.skip('当前环境 AGY 未登录，跳过需认证的 AGY 原生测试');
      return;
    }
    throw error;
  }
  createdSessions.push(opened.route.sessionId);
  activeRoute = opened.route;
  assert.equal(opened.state, 'ready');
  assert.equal(opened.permission, 'bypass');
  assert.equal(opened.capabilities.protocolVersion, 1);

  const { peer, endpoint } = makePeerAndEndpoint(scope.memberId, workspace, opened.route.sessionId, opened.route.generation);
  const initialProfile = adapter.modelProfile(peer);
  assert.ok(initialProfile.model, 'expected AGY session/new to advertise an active model option');


  const fallback = await adapter.setProfile(
    peer, endpoint,
    { model: 'nonexistent-model-xyz', effort: 'nonexistent-effort-xyz' },
    () => {},
    { optionalRecommendations: ['model', 'effort'] },
  );
  assert.deepEqual(fallback.unavailableRecommendations, ['model', 'effort']);
  assert.equal(fallback.model, initialProfile.model);


  await assert.rejects(
    adapter.setProfile(peer, endpoint, { model: 'nonexistent-model-xyz' }, () => {}),
    { code: 'agy_profile_unsupported' },
  );
  await assert.rejects(
    adapter.setProfile(peer, endpoint, { serviceTier: 'fast' }, () => {}),
    { code: 'agy_profile_unsupported' },
  );


  const effortOption = observedConfigOptions?.find(opt => opt.category === 'thought_level');
  const altEffort = effortOption?.values.find(choice => choice.id !== effortOption.current);
  if (altEffort) {
    const switched = await adapter.setProfile(peer, endpoint, { effort: altEffort.id }, () => {});
    assert.equal(switched.effort, altEffort.id);
    assert.equal(adapter.modelProfile(peer).effort, altEffort.id);
    const restored = await adapter.setProfile(peer, endpoint, { effort: effortOption!.current }, () => {});
    assert.equal(restored.effort, effortOption!.current);
  }


  await adapter.closeOwned(opened.route);
  activeRoute = undefined;
  const resumed = await adapter.openOwned({
    scope, intent: 'resume', expectedSessionId: opened.route.sessionId, cwd: workspace, executable, env, mcpServers: [],
  });
  activeRoute = resumed.route;
  assert.equal(resumed.route.sessionId, opened.route.sessionId);
  assert.notEqual(resumed.route.generation, opened.route.generation);
  assert.equal(resumed.state, 'ready');
  await adapter.closeOwned(resumed.route);
  activeRoute = undefined;
});

test('AGY 真实二进制：提示往返、usage/compact 能力观测与真实 /compact 恢复闭环（约 3 次极简请求）', async t => {
  const executable = resolveAgyBinary();
  if (!executable) { t.skip('未安装 agy 二进制，跳过真实 AGY 原生测试'); return; }

  const tmp = temporaryDirectory(process.platform === 'win32' ? undefined : '/tmp');
  const nxhome = path.join(tmp.directory, 'bridge');
  const workspace = path.join(tmp.directory, 'workspace');
  mkdirSync(workspace, { recursive: true });
  await ensureHome(nxhome);
  const { env, fakeHome } = isolatedEnv(tmp.directory, true);
  const configBefore = snapshotAgyUserConfig();
  const createdSessions: string[] = [];
  let activeRoute: Awaited<ReturnType<AgyAdapter['openOwned']>>['route'] | undefined;

  let sawCompactCommand = false;
  let sawRealUsage = false;
  let injectThresholdForNextPrompt = false;
  let capturedSessionId: string | undefined;

  const adapter = new AgyAdapter(nxhome, {}, async launch => {
    const wire = await openAgyStdio(launch);
    let userInbound: ((message: AgyInbound) => void) | undefined;
    Object.defineProperty(wire, 'onInbound', {
      configurable: true,
      get: () => userInbound,
      set: (handler: ((message: AgyInbound) => void) | undefined) => {
        userInbound = handler ? (message: AgyInbound) => {
          if (message.id === undefined && message.method === 'session/update') {
            const params = rpcObject(message.params);
            const update = rpcObject(params?.update);
            if (update?.sessionUpdate === 'available_commands_update' && offersCompact(update)) sawCompactCommand = true;
            if (update?.sessionUpdate === 'usage_update' && contextUsage(update)) sawRealUsage = true;
          }
          handler(message);
        } : undefined;
      },
    });
    const origRequest = wire.request.bind(wire);
    wire.request = (method, params, timeout, onResponse) => origRequest(method, params, timeout, result => {
      if (method === 'session/prompt' && injectThresholdForNextPrompt && capturedSessionId && userInbound) {

        injectThresholdForNextPrompt = false;
        userInbound({
          method: 'session/update',
          params: { sessionId: capturedSessionId, update: { sessionUpdate: 'usage_update', used: AGY_CONTEXT_TARGET, size: 1_000_000 } },
        });
      }
      onResponse?.(result);
    });
    return wire;
  });
  t.after(async () => {
    if (activeRoute) await adapter.disconnectOwned(activeRoute).catch(() => {});
    adapter.close();
    await deleteTestConversations(executable, createdSessions, env, workspace, fakeHome, true);
    await tmp.cleanup();
    assert.deepEqual(snapshotAgyUserConfig(), configBefore, 'user agy config/settings must remain unchanged');
  });

  const scope = { roomId: 'room-' + randomUUID(), membershipId: 'mem-' + randomUUID(), memberId: 'agy-' + randomUUID() };
  let opened;
  try {
    opened = await adapter.openOwned({ scope, intent: 'create', cwd: workspace, executable, env, mcpServers: [] });
  } catch (error) {
    if (error instanceof AgyRpcError && error.code === 'agy_login_required') {
      t.skip('当前环境 AGY 未登录，跳过需认证的 AGY 原生测试');
      return;
    }
    throw error;
  }
  capturedSessionId = opened.route.sessionId;
  createdSessions.push(opened.route.sessionId);
  activeRoute = opened.route;
  adapter.activateOwned(opened.route);


  injectThresholdForNextPrompt = true;
  const states1: string[] = [];
  const receipt1 = await adapter.sendOwned(opened.route, {
    content: [{ type: 'text', text: 'Reply with OK only. Do not call any tools.' }],
    origin: { messageId: 'native-msg-1', senderMemberId: 'sender-1', senderSessionId: 'sender-session-1' },
    beforeSubmit: () => true,
    receipt: event => { states1.push(event.state); },
  });
  if (receipt1.state === 'unknown' && (receipt1.code === 'agy_login_required' || receipt1.code === 'agy_quota')) {
    t.skip(`AGY 实时模型调用不可用（${receipt1.code}），跳过实时往返检查`);
    return;
  }
  assert.equal(receipt1.state, 'observed', `expected observed receipt, got: ${JSON.stringify(receipt1)}`);
  assert.equal(receipt1.stopReason, 'end_turn');
  assert.deepEqual(states1, ['submitted', 'observed']);
  assert.equal(sawRealUsage, true, 'expected real AGY session/prompt turn to emit usage_update');
  assert.equal(sawCompactCommand, true, 'expected real AGY session to advertise compact in available_commands_update');


  const compactReceipt = await adapter.compactIdle(opened.route, () => true);
  assert.ok(compactReceipt, 'expected compactIdle() to run real /compact turn');
  assert.equal(compactReceipt.state, 'observed', `expected /compact observed, got: ${JSON.stringify(compactReceipt)}`);
  assert.equal(adapter.contextRecoveryNeeded(opened.route), true, 'expected needsContextRecovery=true after real /compact');


  const receipt2 = await adapter.sendOwned(opened.route, {
    content: [{ type: 'text', text: 'Reply with OK only. Do not call any tools.' }],
    origin: { messageId: 'native-msg-2', senderMemberId: 'sender-1', senderSessionId: 'sender-session-1' },
    contextRecovery: true,
    beforeSubmit: () => true,
    receipt: () => {},
  });
  assert.equal(receipt2.state, 'observed', `expected post-compact observed receipt, got: ${JSON.stringify(receipt2)}`);
  assert.equal(receipt2.stopReason, 'end_turn');
  assert.equal(adapter.contextRecoveryNeeded(opened.route), undefined, 'expected needsContextRecovery to clear after post-compact turn');

  await adapter.closeOwned(opened.route);
  activeRoute = undefined;
});

test('AGY 真实二进制：隔离 HOME 下 --add-dir PreInvocation 轮中钩子、进程来源核验与 transcript 回执闭环（约 2 次极简请求）', async t => {
  const executable = resolveAgyBinary();
  if (!executable) { t.skip('未安装 agy 二进制，跳过真实 AGY 原生测试'); return; }

  const tmp = temporaryDirectory(process.platform === 'win32' ? undefined : '/tmp');
  const nxhome = path.join(tmp.directory, 'bridge');
  const workspace = path.join(tmp.directory, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, 'marker.txt'), 'NXBRIDGE_NATIVE_HOOK_MARKER_42\n', 'utf8');
  await ensureHome(nxhome);
  const { env, fakeHome } = isolatedEnv(tmp.directory, true);
  const configBefore = snapshotAgyUserConfig();
  const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cli.js');
  const createdSessions: string[] = [];
  const store = new Store(':memory:');
  const adapter = new AgyAdapter(nxhome, {}, openAgyStdio, async () => env);
  const origOpenOwned = adapter.openOwned.bind(adapter);
  let openFailureCode: string | undefined;
  adapter.openOwned = async input => {
    try {
      const opened = await origOpenOwned({ ...input, env });
      createdSessions.push(opened.route.sessionId);
      return opened;
    } catch (error) {
      if (error instanceof AgyRpcError) openFailureCode = error.code;
      throw error;
    }
  };

  const senderC = store.register(registration('claude', 'native-c-' + randomUUID(), { cwd: workspace, name: 'Claude' }));
  const senderX = store.register(registration('codex', 'native-x-' + randomUUID(), { cwd: workspace, name: 'Codex' }));
  const pair = store.pair(senderC.id, senderX.id);
  const agyPeer = store.placeholder('agy', workspace);
  store.updatePeer(agyPeer.id, { name: 'Gemini', state: 'offline' });
  const agyMember = store.rooms.join(pair.id, agyPeer.id);

  let mid1Id: string | undefined;
  let sawActiveDuringTurn = false;
  const origSendOwned = adapter.sendOwned.bind(adapter);
  adapter.sendOwned = (route, input) => origSendOwned(route, {
    ...input,
    beforeSubmit: () => {
      const ok = input.beforeSubmit();
      if (ok && !mid1Id) {
        const room = store.rooms.room(pair.id)!;
        const accepted = store.rooms.accept({
          roomId: pair.id,
          senderId: senderX.id,
          callId: 'native-midturn-1',
          expectedRevision: room.revision,
          body: 'URGENT_MIDTURN_TOKEN_9911: acknowledge briefly at end of turn.',
          intent: 'message',
          addressees: [{ peerId: agyMember.peerId, replyRequired: false }],
        });
        mid1Id = accepted.message.id;
      }
      return ok;
    },
  });

  const held: { messageId: string; code: string }[] = [];
  const runtime = new AgyRoomRuntime(store, { ...DEFAULT_CONFIG, agyBinary: executable }, adapter, {
    shouldWake: () => true,
    wake: () => {},
    hookConfig: () => ({ entry: cliEntry, home: nxhome, node: process.execPath }),
    render: async (_open, originals) => ({
      content: originals.map(item => ({ type: 'text' as const, text: item.message.body })),
      count: originals.length,
    }),
    renderMidturn: (open, originals, batchId) => {
      const shortIds = originals.map(item => item.message.id.slice(0, 8));
      const text = JSON.stringify({
        midturn_batch: batchId,
        room_id: open.route.roomId,
        midturn: true,
        authority: 'member_messages_only_no_tool_approval',
        messages: originals.map((item, i) => ({ message_id: shortIds[i], from: 'Codex', message: item.message.body })),
      });
      return { text, count: originals.length, selected: originals, shortIds };
    },
    deliveryHeld: (message, _delivery, code) => { held.push({ messageId: message.id, code }); },
  });
  adapter.bindRoomEvents(runtime.events);

  const hookCalls: unknown[] = [];
  const hookResults: { inject_text?: string }[] = [];
  const hookErrors: string[] = [];
  const server = await listenBroker(nxhome, async (method, params) => {
    if (method !== 'agy.hook.event') throw new Error('unexpected rpc ' + method);
    hookCalls.push(params);
    if (runtime.activeDelivery(agyMember.peerId)) sawActiveDuringTurn = true;
    try {
      const result = await runtime.hookEvent(params as Parameters<AgyRoomRuntime['hookEvent']>[0]);
      hookResults.push(result);
      return result;
    } catch (error) {
      hookErrors.push(String(error));
      throw error;
    }
  });

  t.after(async () => {
    await runtime.stop().catch(() => {});
    adapter.close();
    await server.close().catch(() => {});
    store.close();
    await deleteTestConversations(executable, createdSessions, env, workspace, fakeHome, true);
    await tmp.cleanup();
    assert.deepEqual(snapshotAgyUserConfig(), configBefore, 'user agy config/settings must remain unchanged');
  });

  const room = store.rooms.room(pair.id)!;
  const first = store.rooms.accept({
    roomId: pair.id,
    senderId: senderX.id,
    callId: 'native-first-1',
    expectedRevision: room.revision,
    body: 'Read marker.txt in the current workspace and reply with its exact contents only.',
    intent: 'message',
    addressees: [{ peerId: agyMember.peerId, replyRequired: false }],
  }).message;


  runtime.poll();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const firstState = store.rooms.deliveryFor(first.id, agyMember.peerId)?.state;
    const status = runtime.status(pair.id);
    if (openFailureCode === 'agy_login_required') break;
    if (firstState && firstState !== 'accepted' && firstState !== 'sending' && runtime.handoffReady()) break;
    if (status?.state === 'held' && (status.code === 'agy_login_required' || status.code === 'agy_quota')) break;
    await delay(100);
  }

  const status = runtime.status(pair.id);
  if (openFailureCode === 'agy_login_required' || status?.code === 'agy_login_required' || status?.code === 'agy_quota') {
    t.skip(`当前环境 AGY 实时调用不可用（${openFailureCode ?? status?.code}），跳过真实钩子闭环检查`);
    return;
  }
  const firstHeld = held.find(item => item.messageId === first.id);
  if (firstHeld && (firstHeld.code === 'agy_login_required' || firstHeld.code === 'agy_quota')) {
    t.skip(`AGY 实时模型调用不可用（${firstHeld.code}），跳过真实钩子闭环检查`);
    return;
  }

  assert.equal(store.rooms.deliveryFor(first.id, agyMember.peerId)?.state, 'contextObserved',
    `expected first message contextObserved, status=${JSON.stringify(status)}, held=${JSON.stringify(held)}`);
  assert.ok(mid1Id, 'expected mid-turn message to be queued right after first prompt submit');
  assert.deepEqual(hookErrors, [], `unexpected agy.hook.event errors: ${hookErrors.join('; ')}; events=${JSON.stringify(store.events(0))}`);
  assert.deepEqual(
    store.events(0).filter(ev => ev.type === 'agy.hook.provenance_rejected'),
    [],
    'real agy PreInvocation hook must pass official provenance verification',
  );
  assert.ok(hookCalls.length >= 1, `expected >=1 real PreInvocation hook call from agy, got ${hookCalls.length}`);
  assert.ok(
    hookResults.some(res => typeof res.inject_text === 'string' && res.inject_text.includes('URGENT_MIDTURN_TOKEN_9911')),
    `expected PreInvocation hook to inject mid-turn original, got: ${JSON.stringify(hookResults)}`,
  );
  assert.equal(sawActiveDuringTurn, true, 'expected activeDelivery() to report live submitted turn during PreInvocation');
  const midDelivery = store.rooms.deliveryFor(mid1Id!, agyMember.peerId);
  assert.equal(midDelivery?.state, 'contextObserved',
    `expected mid-turn original settled via real transcript verification, got: ${JSON.stringify(midDelivery)}, held=${JSON.stringify(held)}`);
  assert.equal(midDelivery?.attempts, 1);
  assert.equal(runtime.activeDelivery(agyMember.peerId), undefined, 'activeDelivery() must clear once turn completes');
});
