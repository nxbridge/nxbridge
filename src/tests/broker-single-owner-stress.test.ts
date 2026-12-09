import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brokerCall, listenBroker } from '../ipc/ipc.js';
import { ensureHome } from '../ipc/home.js';
import { ipcAddress } from '../shared/local-paths.js';
import { readJson } from '../shared/files.js';
import { delay } from '../shared/time.js';
import { ownedProcesses, processRegistryRoot, type OwnedProcessRecord } from '../process/owned-processes.js';
import { ownedProcessState } from '../process/process-stop.js';
import { temporaryDirectory } from './support/temporary.js';
import { requireIndependentWindows } from './support/windows-job.js';

interface PingResult {
  pid: number;
  runtime?: { generation?: string; buildId?: string };
}

interface StarterOutcome {
  ok: boolean;
  pid?: number;
  generation?: string;
  code?: string;
  message?: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

const IPC_MODULE_URL = pathToFileURL(path.resolve(import.meta.dirname, '../ipc/ipc.js')).href;

function isolatedHome(t: test.TestContext): string {

  const temp = temporaryDirectory(process.platform === 'win32' ? undefined : '/tmp');
  t.after(temp.cleanup);
  return temp.directory;
}

function brokerRecordsForHome(home: string): OwnedProcessRecord[] {
  const target = process.platform === 'win32' ? path.resolve(home).toLowerCase() : path.resolve(home);
  const byKey = new Map<string, OwnedProcessRecord>();
  const add = (record: OwnedProcessRecord) => {
    if (record.role !== 'broker') return;
    const recordHome = process.platform === 'win32' ? path.resolve(record.home).toLowerCase() : path.resolve(record.home);
    if (recordHome !== target) return;
    byKey.set(`${record.identity.pid}:${record.identity.startedAt}`, record);
  };
  for (const record of ownedProcesses(home).records) add(record);
  const generationsDir = path.join(processRegistryRoot(), 'test-generations');
  try {
    for (const name of readdirSync(generationsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        add(readJson<OwnedProcessRecord>(path.join(generationsDir, name)));
      } catch {}
    }
  } catch {}
  return [...byKey.values()];
}

async function liveBrokers(home: string): Promise<OwnedProcessRecord[]> {
  const records = brokerRecordsForHome(home);
  const live: OwnedProcessRecord[] = [];
  for (const record of records) {
    if (await ownedProcessState(record.identity) === 'alive') live.push(record);
  }
  return live;
}

async function waitForBrokerDead(identity: { pid: number; startedAt: string }, timeoutMs = 10000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ownedProcessState(identity) === 'dead') return;
    await delay(100);
  }
  assert.equal(await ownedProcessState(identity), 'dead', `owned broker pid=${identity.pid} did not exit within ${timeoutMs}ms`);
}

function spawnStarterProcess(home: string, budgetMs: number, tracked: Set<ChildProcess>): Promise<StarterOutcome> {
  const script = [
    `const { brokerCall } = await import(${JSON.stringify(IPC_MODULE_URL)});`,
    `const home = process.argv[1];`,
    `const budgetMs = Number(process.argv[2]);`,
    `const deadline = performance.now() + budgetMs;`,
    `try {`,
    `  const res = await brokerCall('ping', {}, { home, deadline, timeout: Math.min(budgetMs, 10000) });`,
    `  process.stdout.write(JSON.stringify({ ok: true, pid: res.pid, generation: res.runtime?.generation }) + '\\n');`,
    `} catch (err) {`,
    `  process.stdout.write(JSON.stringify({ ok: false, code: err?.code ?? 'error', message: String(err?.message ?? err) }) + '\\n');`,
    `}`,
  ].join('\n');
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, home, String(budgetMs)], {
    env: { ...process.env, NXBRIDGE_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  tracked.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  return new Promise<StarterOutcome>(resolve => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, budgetMs + 8000);
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      tracked.delete(child);
      const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (lastLine) {
        try {
          const parsed = JSON.parse(lastLine) as Omit<StarterOutcome, 'exitCode' | 'signal'>;
          resolve({ ...parsed, exitCode, signal });
          return;
        } catch {}
      }
      resolve({ ok: false, code: 'child_no_output', message: stderr.trim() || `exit=${exitCode} signal=${signal}`, exitCode, signal });
    });
  });
}

async function stopTrackedChildren(tracked: Set<ChildProcess>): Promise<void> {
  for (const child of [...tracked]) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
  const end = Date.now() + 3000;
  while (tracked.size > 0 && Date.now() < end) await delay(50);
}

test('并发独立进程同时冷启动只产生唯一协调器并可按精确代次干净退出', async t => {
  if (!await requireIndependentWindows(t)) return;
  const home = isolatedHome(t);
  await ensureHome(home);
  const children = new Set<ChildProcess>();
  t.after(() => stopTrackedChildren(children));

  const starters = process.platform === 'win32' ? 4 : 6;
  const outcomes = await Promise.all(
    Array.from({ length: starters }, () => spawnStarterProcess(home, 18000, children)),
  );

  const succeeded = outcomes.filter(item => item.ok);
  assert.ok(succeeded.length >= 1, `expected at least one starter to succeed, got: ${JSON.stringify(outcomes)}`);
  const pids = new Set(succeeded.map(item => item.pid));
  const generations = new Set(succeeded.map(item => item.generation));
  assert.equal(pids.size, 1, `concurrent starters observed multiple broker PIDs: ${JSON.stringify(outcomes)}`);
  assert.equal(generations.size, 1, `concurrent starters observed multiple broker generations: ${JSON.stringify(outcomes)}`);

  const [onlyPid] = [...pids];
  const [onlyGeneration] = [...generations];
  assert.equal(typeof onlyPid, 'number');
  assert.equal(typeof onlyGeneration, 'string');


  await delay(300);
  const recorded = brokerRecordsForHome(home);
  assert.equal(recorded.length, 1, `expected exactly 1 durable broker registration across concurrent cold starters, found ${recorded.length}: ${JSON.stringify(recorded.map(r => r.identity))}`);
  assert.equal(recorded[0]!.identity.pid, onlyPid);
  const live = await liveBrokers(home);
  assert.equal(live.length, 1, `expected exactly 1 live owned broker, found ${live.length}: ${JSON.stringify(live.map(r => r.identity))}`);
  assert.equal(live[0]!.identity.pid, onlyPid);

  const shutdown = await brokerCall<{ stopping: boolean }>(
    'shutdown',
    { reason: 'test_cleanup', expectedBroker: { pid: onlyPid, generation: onlyGeneration } },
    { home, start: false, timeout: 10000 },
  );
  assert.equal(shutdown.stopping, true);
  await waitForBrokerDead(live[0]!.identity);
  assert.equal((await liveBrokers(home)).length, 0);
});

test('存活但事件循环停滞的协调器遇到并发独立进程启动时不增殖、不删活端点且恢复后继续服务', { skip: process.platform === 'win32' }, async t => {
  const home = isolatedHome(t);
  await ensureHome(home);
  const children = new Set<ChildProcess>();
  let pausedPid: number | undefined;
  t.after(async () => {
    if (pausedPid !== undefined) {
      try { process.kill(pausedPid, 'SIGCONT'); } catch {}
    }
    await stopTrackedChildren(children);
  });

  const initial = await brokerCall<PingResult>('ping', {}, { home, timeout: 15000 });
  const originalPid = initial.pid;
  const originalGeneration = initial.runtime?.generation;
  assert.ok(originalGeneration, 'initial broker should report runtime generation');

  const socketPath = ipcAddress(home);
  const initialStat = lstatSync(socketPath, { bigint: true });
  assert.ok(initialStat.isSocket());
  const beforeKeys = new Set(brokerRecordsForHome(home).map(r => `${r.identity.pid}:${r.identity.startedAt}`));


  pausedPid = originalPid;
  process.kill(originalPid, 'SIGSTOP');
  let outcomes: StarterOutcome[];
  try {
    outcomes = await Promise.all(
      Array.from({ length: 4 }, () => spawnStarterProcess(home, 7000, children)),
    );
  } finally {
    process.kill(originalPid, 'SIGCONT');
    pausedPid = undefined;
  }


  await delay(400);


  for (const outcome of outcomes) {
    if (outcome.ok) {
      assert.equal(outcome.pid, originalPid, `starter reached a replacement broker during stall: ${JSON.stringify(outcome)}`);
      assert.equal(outcome.generation, originalGeneration);
    }
  }

  const afterStat = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  assert.ok(afterStat, 'live broker socket must not be unlinked while owner is stalled');
  assert.ok(afterStat.isSocket(), 'live broker socket entry must remain a Unix socket');
  assert.equal(afterStat.dev, initialStat.dev, 'live broker socket device changed during stall');
  assert.equal(afterStat.ino, initialStat.ino, 'live broker socket inode was replaced while owner was alive');

  const resumed = await brokerCall<PingResult>('ping', {}, { home, start: false, timeout: 5000 });
  assert.equal(resumed.pid, originalPid, 'original live broker must remain the sole active owner after stall ends');
  assert.equal(resumed.runtime?.generation, originalGeneration);

  const live = await liveBrokers(home);
  assert.equal(live.length, 1, `expected no broker multiplication after stall, found ${live.length}: ${JSON.stringify(live.map(r => r.identity))}`);
  assert.equal(live[0]!.identity.pid, originalPid);
  const newBrokers = brokerRecordsForHome(home).filter(r => !beforeKeys.has(`${r.identity.pid}:${r.identity.startedAt}`));
  assert.equal(newBrokers.length, 0, `concurrent starters must not spawn duplicate brokers while live owner is stalled, spawned: ${JSON.stringify(newBrokers.map(r => r.identity))}`);

  await brokerCall('shutdown', { reason: 'test_cleanup', expectedBroker: { pid: originalPid, generation: originalGeneration } }, { home, start: false, timeout: 10000 });
  await waitForBrokerDead(live[0]!.identity);
  assert.equal((await liveBrokers(home)).length, 0);
});

test('POSIX/macOS accept-backlog 饱和下不因连接拒绝或超时误删存活监听端点', { skip: process.platform === 'win32' }, async t => {
  const home = isolatedHome(t);
  await ensureHome(home);
  const socketPath = path.join(home, 'run', 'backlog-live.sock');
  const listenerCode = [
    `const net = require('node:net');`,
    `const server = net.createServer(s => { s.on('error', () => {}); });`,
    `server.listen({ path: process.argv[1], backlog: 1 }, () => process.stdout.write('READY\\n'));`,
    `process.on('SIGTERM', () => server.close(() => process.exit(0)));`,
  ].join('\n');
  const listener = spawn(process.execPath, ['-e', listenerCode, socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const listenerClosed = once(listener, 'close');
  const rawSockets: net.Socket[] = [];
  let listenerPaused = false;
  let takeoverServer: Awaited<ReturnType<typeof listenBroker>> | undefined;

  t.after(async () => {
    for (const s of rawSockets) s.destroy();
    if (listenerPaused && listener.pid) {
      try { process.kill(listener.pid, 'SIGCONT'); } catch {}
    }
    await takeoverServer?.close();
    if (listener.exitCode === null && listener.signalCode === null) {
      try { listener.kill('SIGKILL'); } catch {}
    }
    await listenerClosed.catch(() => {});
  });

  await Promise.race([
    once(listener.stdout, 'data'),
    listenerClosed.then(() => { throw new Error('owned backlog test listener exited before ready'); }),
  ]);
  const initialStat = lstatSync(socketPath, { bigint: true });
  assert.ok(initialStat.isSocket());


  listenerPaused = true;
  process.kill(listener.pid!, 'SIGSTOP');
  for (let i = 0; i < 12; i++) {
    const client = net.createConnection(socketPath);
    client.on('error', () => {});
    rawSockets.push(client);
  }
  await delay(100);

  let takeoverError: unknown;
  try {
    takeoverServer = await listenBroker(home, async () => ({ role: 'intruder' }), socketPath);
  } catch (error) {
    takeoverError = error;
  } finally {
    for (const s of rawSockets) s.destroy();
    rawSockets.length = 0;
    process.kill(listener.pid!, 'SIGCONT');
    listenerPaused = false;
  }

  assert.equal(takeoverServer, undefined, 'listenBroker must refuse takeover of a live saturated listener');
  assert.ok(takeoverError, 'expected listenBroker to reject when a live listener is saturated');

  const afterStat = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  assert.ok(afterStat, 'live listener socket must not be unlinked on accept-backlog saturation');
  assert.ok(afterStat.isSocket(), 'live listener socket entry must remain a Unix socket');
  assert.equal(afterStat.dev, initialStat.dev);
  assert.equal(afterStat.ino, initialStat.ino);


  const verifyDeadline = Date.now() + 2000;
  for (;;) {
    const verify = net.createConnection(socketPath);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('live listener did not accept after SIGCONT')), 1000);
        verify.once('connect', () => { clearTimeout(timer); resolve(); });
        verify.once('error', error => { clearTimeout(timer); reject(error); });
      });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'EAGAIN' || code === 'ECONNREFUSED') && Date.now() < verifyDeadline) {
        await delay(50);
        continue;
      }
      throw error;
    } finally {
      verify.destroy();
    }
  }
});

test('旧协调器按精确代次校验停止并允许唯一继任者干净接手', async t => {
  if (!await requireIndependentWindows(t)) return;
  const home = isolatedHome(t);
  await ensureHome(home);

  const first = await brokerCall<PingResult>('ping', {}, { home, timeout: 15000 });
  const firstGen = first.runtime?.generation;
  assert.ok(firstGen);
  const firstLive = await liveBrokers(home);
  assert.equal(firstLive.length, 1);
  assert.equal(firstLive[0]!.identity.pid, first.pid);


  await assert.rejects(
    brokerCall('shutdown', { reason: 'test_cleanup', expectedBroker: { pid: first.pid, generation: 'wrong-generation' } }, { home, start: false, timeout: 5000 }),
    { code: 'broker_changed' },
  );
  const stillFirst = await brokerCall<PingResult>('ping', {}, { home, start: false, timeout: 5000 });
  assert.equal(stillFirst.pid, first.pid);
  assert.equal(stillFirst.runtime?.generation, firstGen);


  const stopped = await brokerCall<{ stopping: boolean }>(
    'shutdown',
    { reason: 'test_cleanup', expectedBroker: { pid: first.pid, generation: firstGen } },
    { home, start: false, timeout: 10000 },
  );
  assert.equal(stopped.stopping, true);
  await waitForBrokerDead(firstLive[0]!.identity);
  assert.equal((await liveBrokers(home)).length, 0);


  const second = await brokerCall<PingResult>('ping', {}, { home, timeout: 15000 });
  assert.ok(second.runtime?.generation);
  assert.notDeepEqual({pid:second.pid,generation:second.runtime?.generation},{pid:first.pid,generation:firstGen});
  const secondLive = await liveBrokers(home);
  assert.equal(secondLive.length, 1);
  assert.equal(secondLive[0]!.identity.pid, second.pid);

  await brokerCall('shutdown', { reason: 'test_cleanup', expectedBroker: { pid: second.pid, generation: second.runtime?.generation } }, { home, start: false, timeout: 10000 });
  await waitForBrokerDead(secondLive[0]!.identity);
  assert.equal((await liveBrokers(home)).length, 0);
});
