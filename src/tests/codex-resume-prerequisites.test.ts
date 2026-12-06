import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { verifyCodexResumePrerequisites } from '../hosts/codex/codex-resume-prerequisites.js';
import type { HostLaunch } from '../hosts/host-launch.js';
import type { SessionProfile } from '../hosts/codex/codex-session-profile.js';
import { temporary } from './support/temporary.js';
import { hostControlFailure } from '../hosts/host-control.js';

function fixture(t: TestContext) {
  const home = temporary(t);
  const configHome = path.join(home, 'codex');
  const cwd = path.join(home, 'original');
  const launch: HostLaunch = {
    host: 'codex', executable: { command: process.execPath, prefix: ['fixture'] },
    configHome, cwd: home, env: { CODEX_HOME: configHome, PWD: home }, method: 'command', notes: [],
    environment: { source: 'fixture', dropped: [], replaced: [], inheritedLoopbackProxy: [] },
  };
  const profile: SessionProfile = {
    sessionId: 'fixture-session', offset: 30, verified: true, complete: true, meta: {},
    settings: { cwd, modelProvider: 'original-provider' },
  };
  return { home, configHome, cwd, launch, profile };
}

const startup = (requirements: unknown) => JSON.stringify({ appServerVersion: '0.170.0', configRequirements: { requirements } });

test('使用所选入口、原会话目录和已保存的提供方发起只读原生核验', async t => {
  const input = fixture(t);
  input.profile.settings.modelProvider = '原始提供方 "\\"';
  await verifyCodexResumePrerequisites(input, async (host, args, options) => {
    assert.equal(host, 'codex');
    assert.equal(options?.launch, input.launch);
    assert.equal(options?.cwd, input.cwd);
    assert.equal(options?.env?.PWD, input.cwd);
    assert.equal(options?.home, input.home);
    assert.ok(args.includes('model_provider=' + JSON.stringify(input.profile.settings.modelProvider)));
    assert.deepEqual(args.slice(-2), ['app-server', '--print-startup-config']);
    return startup(null);
  });
});

test('原配置目录或会话提供方证据不符时，不调用所选入口', async t => {
  const input = fixture(t);
  const run = async () => assert.fail('未核验设置不应调用 Codex');
  input.launch.env.CODEX_HOME = path.join(input.home, 'unrelated');
  await assert.rejects(verifyCodexResumePrerequisites(input, run), { code: 'original_home_changed' });
  input.launch.env.CODEX_HOME = input.configHome;
  input.profile.live = { modelProvider: 'live-provider' };
  await assert.rejects(verifyCodexResumePrerequisites(input, run), { code: 'restart_profile_unverified' });
  delete input.profile.live;
  delete input.profile.settings.modelProvider;
  await assert.rejects(verifyCodexResumePrerequisites(input, run), { code: 'restart_profile_unverified' });
});

test('旧会话使用元数据记录的模型供应商及目录，较新的设置和实时证据优先', async t => {
  const input = fixture(t);
  input.profile.settings = {};
  input.profile.meta = { model_provider: 'recorded-provider', cwd: input.cwd };
  input.profile.live = { modelProvider: 'recorded-provider' };
  await verifyCodexResumePrerequisites(input, async (_host, args, options) => {
    assert.ok(args.includes('model_provider="recorded-provider"'));
    assert.equal(options?.cwd, input.cwd);
    assert.equal(options?.env?.PWD, input.cwd);
    return startup(null);
  });

  input.profile.settings = { modelProvider: 'updated-provider', cwd: input.home };
  await assert.rejects(verifyCodexResumePrerequisites(input, async () => assert.fail('实时供应商不符时不能探测')), { code: 'restart_profile_unverified' });
  input.profile.live.modelProvider = 'updated-provider';
  await verifyCodexResumePrerequisites(input, async (_host, args, options) => {
    assert.ok(args.includes('model_provider="updated-provider"'));
    assert.equal(options?.cwd, input.home);
    return startup(null);
  });
});

test('受管覆盖和缺少协议字段无法通过原生核验，额外字段不影响结果', async t => {
  const input = fixture(t);
  await assert.rejects(verifyCodexResumePrerequisites(input, async () => startup({ modelProvider: 'managed' })), { code: 'restart_provider_conflict' });
  await assert.rejects(verifyCodexResumePrerequisites(input, async () => startup({ unrelated: true })), { code: 'restart_config_probe_unavailable' });
  await verifyCodexResumePrerequisites(input, async () => startup({ modelProvider: 'original-provider', unrelated: true }));
});

test('超时和不完整输出可重查，只有明确拒绝原生开关才报告入口不支持', async t => {
  const input = fixture(t);
  const stderr = "error: unexpected argument '--print-startup-config' found\nfixture-private-output";
  const fail = (code: number | string, output = '') => async () => {
    throw hostControlFailure('codex', [], { code, stderr: output, stdout: '' });
  };
  for (const [run, code] of [
    [fail('ETIMEDOUT', stderr), 'restart_config_probe_unavailable'],
    [fail(2, '其他用法错误'), 'restart_config_probe_unavailable'],
    [fail(2, stderr), 'restart_config_probe_unsupported'],
  ] as const) {
    await assert.rejects(verifyCodexResumePrerequisites(input, run), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error && error.code === code);
      assert.equal(error.cause, undefined);
      assert.ok(!error.message.includes('fixture-private-output'));
      return true;
    });
  }
});

test('真实控制命令的失败输出可识别缺失提供方，错误诊断不携带原生凭据', async t => {
  const input = fixture(t), script = path.join(input.home, 'startup-probe.mjs'), secret = 'fixture-startup-credential';
  mkdirSync(input.cwd);mkdirSync(input.configHome);
  writeFileSync(script, `console.log(JSON.stringify({error:{message:'Model provider \`original-provider\` not found '+process.env.FIXTURE_API_KEY}}));process.exitCode=1;`, 'utf8');
  input.launch.executable = { command: process.execPath, prefix: [script] };
  input.launch.env = { ...process.env, CODEX_HOME: input.configHome, FIXTURE_API_KEY: secret };
  await assert.rejects(verifyCodexResumePrerequisites(input), error => {
    assert.equal((error as {code?:string}).code, 'restart_provider_unavailable');
    assert.doesNotMatch(inspect(error, {showHidden:true, depth:8}) + JSON.stringify(error), /fixture-startup-credential/);
    return true;
  });
});

test('缺失提供方、配置错误或探测失败只报告清理后的诊断', async t => {
  const input = fixture(t);
  const secret = 'fixture-auth-value';
  const failed = (stdout: string) => async () => {
    throw hostControlFailure('codex', [], { stdout, stderr: secret });
  };
  for (const [stdout, code] of [
    [JSON.stringify({ error: { message: secret, data: { detail: 'Model provider `original-provider` not found' } } }), 'restart_provider_unavailable'],
    [JSON.stringify({ error: { message: `TOML parse error: ${secret}` } }), 'restart_config_unavailable'],
    [secret, 'restart_config_probe_unavailable'],
    [startup(null), 'restart_config_probe_unavailable'],
  ] as const) {
    await assert.rejects(verifyCodexResumePrerequisites(input, failed(stdout)), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error && error.code === code);
      assert.equal(error.cause, undefined);
      assert.ok(!error.message.includes(secret));
      assert.ok(error.message.includes(JSON.stringify(input.configHome)));
      return true;
    });
  }
});
