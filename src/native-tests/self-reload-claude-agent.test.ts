import test from 'node:test';
import { verifyClaudeSelfReload } from './self-reload-claude-fixture.js';

test('实际 Claude 用户窗口在原生 Agent 完成后自动重载并继续原会话',
  {skip:process.platform!=='win32',timeout:170000},t=>verifyClaudeSelfReload(t,'completed-agent'));
