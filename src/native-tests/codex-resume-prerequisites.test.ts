import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { verifyCodexResumePrerequisites } from '../hosts/codex/codex-resume-prerequisites.js';
import type { SessionProfile } from '../hosts/codex/codex-session-profile.js';
import { temporary } from '../tests/support/temporary.js';

test('原生启动配置在默认提供方可用时仍拒绝缺失的原提供方，补回后可以继续', { timeout: 60000 }, async t => {
  const home = temporary(t);
  const configHome = path.join(home, 'codex');
  const cwd = path.join(home, 'project');
  mkdirSync(configHome);
  mkdirSync(cwd);
  const codexBinary = process.env.NXBRIDGE_TEST_CODEX_BINARY;
  const launch = selectHostLaunch('codex', { ...DEFAULT_CONFIG, codexHome: configHome, codexBinary }, { home, cwd });
  const profile: SessionProfile = {
    sessionId: 'probe-only', offset: 30, complete: true, verified: true, meta: {},
    settings: { cwd, modelProvider: 'saved-provider' },
  };
  const input = { home, configHome, launch, profile };
  const filename = path.join(configHome, 'config.toml');
  const provider = (id: string) => `\n[model_providers.${id}]\nname="隔离启动核验"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`;
  const config = 'model_provider="default-provider"\ncheck_for_update_on_startup=false\n' + provider('default-provider');
  writeFileSync(filename, config, 'utf8');
  await assert.rejects(verifyCodexResumePrerequisites(input), { code: 'restart_provider_unavailable' });
  writeFileSync(filename, config + provider('saved-provider'), 'utf8');
  await verifyCodexResumePrerequisites(input);
  writeFileSync(filename, 'model_provider="fixture-auth-value\n', 'utf8');

  profile.settings.modelProvider = 'openai';
  await assert.rejects(verifyCodexResumePrerequisites(input), (error: unknown) => {
    assert.ok(error instanceof Error && 'code' in error);
    assert.equal(error.code, 'restart_config_unavailable');
    assert.ok(!error.message.includes('fixture-auth-value'));
    return true;
  });
});
