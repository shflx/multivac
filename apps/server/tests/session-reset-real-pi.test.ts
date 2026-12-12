import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession, type AgentSession } from '@earendil-works/pi-coding-agent';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeModelSettingsCatalogFactory } from '../src/runtime/executors/fake-model-settings-catalog.js';
import { PiCoordinatorAdapter } from '../src/runtime/executors/pi-coordinator-adapter.js';
import { DefaultPiCoordinatorSessionFactory } from '../src/runtime/executors/pi-session-factory.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

test('真实 Pi 重置在登记前预建绑定，正式打开新会话时加载 Skill', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-reset-pi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = testApplicationEnvironment(root);
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const authPath = join(agentDir, 'auth.json');
  await writeFile(authPath, JSON.stringify({ deepseek: { type: 'api_key', key: 'test-only' } }));
  await writeFile(join(env.MULTIVAC_DATA_DIR!, 'model-settings.json'), JSON.stringify({
    revision: 1, defaultProfileId: 'deep', commands: [],
    profiles: [{ profileId: 'deep', provider: 'deepseek', modelId: 'deepseek-flash', protocol: 'openai-completions',
      displayName: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1' }],
  }));
  const sessions = new Map<string, AgentSession>();
  const adapter = new PiCoordinatorAdapter({ agentDir, sessionDir: join(root, 'sessions'),
    sessionFactory: new DefaultPiCoordinatorSessionFactory({ authPath, temporaryRoot: root,
      createAgentSession: async options => {
        const result = await createAgentSession(options);
        sessions.set(result.session.sessionId, result.session);
        return result;
      },
    }),
  });
  const app = createMultivacApplication(env, {
    coordinatorAdapter: adapter, modelSettingsCatalogFactory: new FakeModelSettingsCatalogFactory(),
  });
  try {
    await app.ready;
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/api/sessions`;
    const post = (path: string, body: unknown) => fetch(url + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const created = await post('', { sessionId: 'original', title: '重置测试' });
    assert.equal(created.status, 201, await created.text());
    const source = adapter.readActiveBranch('original');
    assert.ok(source.ok);
    sessions.get(source.value.runtimeSessionId)!.sessionManager.appendMessage({ role: 'user', content: '旧消息', timestamp: Date.now() });

    const reset = await post('/original/reset', { commandId: 'reset-once' });
    const result = await reset.json();
    assert.equal(reset.status, 200, JSON.stringify(result));
    assert.ok(result.archived.archivedAt);
    const id = result.session.sessionId;
    const opened = await fetch(`${url}/${id}/session`);
    assert.equal(opened.status, 200, await opened.text());
    const target = adapter.readActiveBranch(id);
    assert.ok(target.ok);
    assert.deepEqual(target.value.messages, []);
    assert.notEqual(target.value.runtimeSessionId, source.value.runtimeSessionId);
    assert.ok(sessions.get(target.value.runtimeSessionId)!.getActiveToolNames().includes('skill_load'));
  } finally {
    app.server.close();
    app.close();
  }
});
