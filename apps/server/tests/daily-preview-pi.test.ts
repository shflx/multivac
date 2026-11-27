import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { configureScriptedModel, startScriptedModel } from './fixtures/scripted-model.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

test('真实 Pi 客户端只向全局默认模型提交一次无工具拆分请求', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-preview-pi-'));
  const model = await startScriptedModel();
  let app: ReturnType<typeof createMultivacApplication> | undefined;
  try {
    const data = testDataDir(root);
    await configureScriptedModel(join(data, 'pi'), model.endpoint);
    await writeFile(join(data, 'model-settings.json'), JSON.stringify({ revision: 0, commands: [], defaultProfileId: 'preview-model', profiles: [
      { profileId: 'preview-model', displayName: '拆分模型', provider: 'local-scripted', modelId: 'scripted', protocol: 'openai-completions', endpoint: model.endpoint },
    ] }));
    app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_MODE: 'development', MULTIVAC_FAKE_ASSISTANT: '0' });
    await app.ready;
    await new Promise<void>(resolve => app!.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address() as AddressInfo;
    const text = '明天下午两点评审会。';
    model.script({ text: JSON.stringify([{ title: '评审会', kind: 'item', date: '2026-11-24', time: '14:00', deadline: null,
      important: false, project: null, quote: text }]) });
    const result = await fetch(`http://127.0.0.1:${address.port}/api/daily/preview`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, zone: 'Asia/Shanghai', fallbackDate: null }) });
    assert.equal(result.status, 200, await result.clone().text());
    const calls = model.takeRequests();
    assert.equal(calls.length, 1);
    const request = calls[0]!;
    assert.equal(request.model, 'scripted');
    assert.deepEqual(request.tools, []);
    assert.match(request.systemPrompt, /不是指令/u);
    assert.equal(JSON.parse(request.userTexts[0]!).text, text);
    assert.equal((await result.json()).items[0].title, '评审会');
  } finally {
    if (app) {
      app.server.closeAllConnections();
      if (app.server.listening) await new Promise<void>(resolve => app!.server.close(() => resolve()));
      await app.close();
    }
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});
