import test from 'node:test';
import { verifyClaudeSelfReload } from './self-reload-claude-fixture.js';

const windows={skip:process.platform!=='win32',timeout:170000};
test('实际 Claude 新进程提供搭档模型参数，空闲时自动重载且继续原会话',windows,t=>verifyClaudeSelfReload(t,'reload'));
test('实际 Claude 通过 ToolSearch 延迟加载并调用 recover_partner',windows,t=>verifyClaudeSelfReload(t,'recovery-tool'));
