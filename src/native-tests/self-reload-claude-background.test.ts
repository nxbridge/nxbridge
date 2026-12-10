import test from 'node:test';
import { verifyClaudeSelfReload } from './self-reload-claude-fixture.js';

test('实际 Claude 用户窗口自动重载，原生后台 Shell 不间断且原会话继续',
  {skip:process.platform!=='win32',timeout:170000},t=>verifyClaudeSelfReload(t,'background-shell'));
