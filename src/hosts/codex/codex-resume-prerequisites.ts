import path from 'node:path';
import type { HostLaunch } from '../host-launch.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { runCli } from '../../process/host-command.js';
import { hostControlResult } from '../../shared/host-control-error.js';
import { BridgeError } from '../../shared/errors.js';
import { sameDirectory } from '../../shared/files.js';
import { CODEX_RESTORE_BOOTSTRAP } from './codex-isolation.js';
import type { SessionProfile } from './codex-session-profile.js';

interface ResumePrerequisites {
  home: string;
  configHome: string;
  launch: HostLaunch;
  profile: SessionProfile;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function startupResult(output: unknown): Record<string, unknown> | undefined {
  if (typeof output === 'string') {
    try { return object(JSON.parse(output)); } catch {                    }
  }
}


export async function verifyCodexResumePrerequisites({ home, configHome, launch, profile }: ResumePrerequisites, run = runCli): Promise<void> {
  const modelProvider = profile.settings.modelProvider ?? profile.meta.model_provider;
  const cwd = profile.settings.cwd ?? profile.meta.cwd;
  if (typeof modelProvider !== 'string' || !modelProvider || typeof cwd !== 'string' || !path.isAbsolute(cwd)
    || (profile.live?.modelProvider !== undefined && profile.live.modelProvider !== modelProvider)) {
    throw new BridgeError('restart_profile_unverified', '无法确认原 Codex 会话用的模型供应商或工作目录，请在原会话中核对设置。');
  }
  if (!launch.env.CODEX_HOME || !sameDirectory(configHome, launch.configHome) || !sameDirectory(configHome, launch.env.CODEX_HOME)) {
    throw new BridgeError('original_home_changed', `所选 Codex 入口指向不同的配置目录。请恢复原配置目录 ${JSON.stringify(configHome)} 后重试。`);
  }

  const provider = JSON.stringify(modelProvider);
  const location = `配置目录 ${JSON.stringify(configHome)}、工作目录 ${JSON.stringify(cwd)}`;
  let result: Record<string, unknown> | undefined;
  let failed = false;
  try {

    result = startupResult(await run('codex', [
      '--no-daemon', ...CODEX_RESTORE_BOOTSTRAP, '-c', `model_provider=${provider}`,
      'app-server', '--print-startup-config',
    ], { home, launch, config: DEFAULT_CONFIG, cwd, env: { ...launch.env, PWD: cwd }, timeout: 8000 }));
  } catch (error) {

    failed = true;
    const native = hostControlResult(error);
    if (native?.code === 2 && typeof native.stderr === 'string'
      && /^error: unexpected argument '--print-startup-config' found\b/m.test(native.stderr)) {
      throw new BridgeError('restart_config_probe_unsupported', `所选 Codex 入口不支持 app-server --print-startup-config（${location}）。请检查原来用的 Codex 入口。`);
    }
    result = startupResult(native?.stdout);
  }

  const configError = object(result?.error);
  if (typeof configError?.message === 'string') {
    const detail = object(configError.data)?.detail;
    const missing = `Model provider \`${modelProvider}\` not found`;
    if (configError.message.includes(missing) || (typeof detail === 'string' && detail.includes(missing))) {
      throw new BridgeError('restart_provider_unavailable', `所选 Codex 没法从当前配置加载原会话用的模型供应商 ${provider}，请检查配置里这个供应商的定义和语法（${location}）。`);
    }
    throw new BridgeError('restart_config_unavailable', `所选 Codex 无法加载恢复会话所需的配置（${location}）。请检查原目录、项目和组织的 Codex 配置。`);
  }

  const requirements = object(result?.configRequirements)?.requirements;
  const forcedProvider = requirements === null ? null : object(requirements)?.modelProvider;
  if (failed || typeof result?.appServerVersion !== 'string' || !result.appServerVersion
    || (forcedProvider !== null && (typeof forcedProvider !== 'string' || !forcedProvider))) {
    throw new BridgeError('restart_config_probe_unavailable', `所选 Codex 入口还没有返回可核验的启动配置（${location}）。`);
  }
  if (forcedProvider !== null && forcedProvider !== modelProvider) {
    throw new BridgeError('restart_provider_conflict', `所选 Codex 的受管配置要求使用别的模型供应商，请恢复允许原来的供应商 ${provider} 的配置（${location}）。`);
  }
}
