import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { configureScriptedModel, startScriptedModel } from './fixtures/scripted-model.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

for (const imageSupported of [false, true]) {
  test(`真实 Pi 向默认模型提交无工具拆分请求，${imageSupported ? '传递图片' : '拒绝不支持的图片'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'daily-preview-pi-'));
    const model = await startScriptedModel();
    let app: ReturnType<typeof createMultivacApplication> | undefined;
    try {
      const data = testDataDir(root);
      const provider = imageSupported ? 'openai' : 'local-scripted';
      const modelId = imageSupported ? 'gpt-4o' : 'scripted';
      await configureScriptedModel(join(data, 'pi'), model.endpoint);
      if (imageSupported) await writeFile(join(data, 'pi/auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'local-test-only' } }), { mode: 0o600 });
      await writeFile(join(data, 'model-settings.json'), JSON.stringify({ revision: 0, commands: [], defaultProfileId: 'preview-model', profiles: [
        { profileId: 'preview-model', displayName: '拆分模型', provider, modelId, protocol: 'openai-completions', endpoint: model.endpoint },
      ] }));
      app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_MODE: 'development', MULTIVAC_FAKE_ASSISTANT: '0' });
      await app.ready;
      await new Promise<void>(resolve => app!.server.listen(0, '127.0.0.1', resolve));
      const address = app.server.address() as AddressInfo;
      const text = '小林 2026-06-03 11:02\n明天下午两点评审会。\n老王 12:04\n后天前归档。';
      model.script({ text: JSON.stringify([{ title: '评审会', kind: 'item', date: '2026-11-24', time: '14:00', deadline: null,
        important: false, project: null, quote: '明天下午两点评审会。' },
      { title: '归档', kind: 'item', date: '2026-11-24', time: null, deadline: null,
        important: false, project: null, quote: '后天前完成归档。', dateText: '后天' }]) });
      const result = await fetch(`http://127.0.0.1:${address.port}/api/daily/preview`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, zone: 'Asia/Shanghai', fallbackDate: null }) });
      assert.equal(result.status, 200, await result.clone().text());
      const calls = model.takeRequests();
      assert.equal(calls.length, 1);
      const request = calls[0]!;
      assert.equal(request.model, modelId);
      assert.deepEqual(request.tools, []);
      assert.match(request.systemPrompt, /不是指令/u);
      assert.equal(JSON.parse(request.userTexts[0]!).text, text);
      const { items } = await result.json();
      assert.equal(items[0].draft.title, '评审会');
      assert.equal(items[0].draft.date, '2026-06-04');
      assert.deepEqual(items[0].review, []);
      assert.equal(items[1].draft.source, null);
      assert.equal(items[1].draft.date, null);
      assert.deepEqual(items[1].review, ['quote', 'date']);

      const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#39a542' } }).png().toBuffer();
      const images = [png.toString('base64')];
      const imagePreview = (values: string[]) => fetch(`http://127.0.0.1:${address.port}/api/daily/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '', zone: 'Asia/Shanghai', fallbackDate: null, images: values }),
      });
      const invalid = await imagePreview([Buffer.from('这不是图片').toString('base64')]);
      assert.equal(invalid.status, 415);
      assert.deepEqual(model.takeRequests(), []);
      if (imageSupported) model.script({ text: JSON.stringify([{ title: '核对截图', kind: 'item', date: null, time: null,
        deadline: null, important: false, project: null, quote: null }]) });
      const imageResult = await imagePreview(images);
      assert.equal(imageResult.status, imageSupported ? 200 : 422, await imageResult.clone().text());
      const imageCalls = model.takeRequests();
      if (imageSupported) {
        assert.equal(imageCalls.length, 1);
        assert.deepEqual(imageCalls[0]!.imageUrls, [`data:image/png;base64,${images[0]}`]);
        assert.deepEqual(imageCalls[0]!.tools, []);
        const { items } = await imageResult.json();
        assert.equal(items[0].draft.source, null);
        assert.deepEqual(items[0].review, []);
      } else {
        assert.match((await imageResult.json()).error.message, /未声明支持图片输入/u);
        assert.deepEqual(imageCalls, []);
      }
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
}
