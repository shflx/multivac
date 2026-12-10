import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AssistantSessionPageResponse, SendAssistantMessageCommand } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { startScriptedModel } from './fixtures/scripted-model.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

for (const streamingBehavior of ['steer', 'followUp'] as const) {
  for (const source of ['手贴图', '事项图', '纯文本'] as const) {
    test(`真实 Pi：${streamingBehavior} 追加${source}进入原运行和会话历史`, { timeout: 20_000 }, async t => {
      const { signal } = t;
      const root = await mkdtemp(join(tmpdir(), 'multivac-queued-images-'));
      let model: Awaited<ReturnType<typeof startScriptedModel>> | undefined;
      let app: ReturnType<typeof createMultivacApplication> | undefined;
      t.after(async () => {
        try { await model?.close(); }
        finally {
          try {
            const application = app;
            if (application) {
              const stopped = new Promise<void>(resolve => application.server.close(() => resolve()));
              application.server.closeAllConnections();
              try { await application.close(); } finally { await stopped; }
            }
          } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
        }
      });
      model = await startScriptedModel();
      const dataDir = testDataDir(root);
      await mkdir(join(dataDir, 'pi'), { recursive: true });
      await writeFile(join(dataDir, 'pi/auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'local-test-only' } }), { mode: 0o600 });
      await writeFile(join(dataDir, 'model-settings.json'), JSON.stringify({ revision: 0, profiles: [{ profileId: 'scripted', displayName: '本机脚本模型', provider: 'openai', modelId: 'gpt-4o', protocol: 'openai-completions', endpoint: model.endpoint }], defaultProfileId: 'scripted', commands: [] }));
      const application = app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_MODE: 'development', MULTIVAC_FAKE_ASSISTANT: '0', MULTIVAC_PROVIDER: 'openai', MULTIVAC_MODEL: 'gpt-4o' });
      await application.ready;
      await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(application.server.address() as AddressInfo).port}`;
      const request = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]) });
      const post = (path: string, body: unknown) => request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const project = await post('/api/projects', { name: '验证运行中追加' });
      assert.equal(project.status, 201, await project.clone().text());
      const { project: { projectId }, workspace: { workspaceId } } = await project.json();
      const sessionId = randomUUID();
      const created = await post('/api/sessions', { sessionId, workspaceId, title: '运行中追加' });
      assert.equal(created.status, 201, await created.clone().text());
      const work = `/api/sessions/${sessionId}`;
      const turn = (text: string, fields: Partial<SendAssistantMessageCommand> = {}) => post(`${work}/turns`, {
        assistantSessionId: sessionId, commandId: randomUUID(), text, contextRefs: [], ...fields,
      });
      const png = source === '纯文本' ? undefined : await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
      const fields: Partial<SendAssistantMessageCommand> = { streamingBehavior, commandId: randomUUID() };
      if (source === '手贴图' && png) {
        const upload = await request(`${work}/images`, { method: 'POST', body: new Uint8Array(png) });
        assert.equal(upload.status, 200, await upload.clone().text());
        fields.imageIds = [(await upload.json()).id];
      } else if (source === '事项图' && png) {
        const upload = await post('/api/daily/images', { name: '事项.png', data: png.toString('base64') });
        assert.equal(upload.status, 200, await upload.clone().text());
        const daily = await post('/api/daily', { commandId: randomUUID(), kind: 'create', items: [{ kind: 'bug', title: '附有截图的事项', projectId, date: '2026-05-01', time: null, deadline: null, important: false, source: null, images: [await upload.json()] }] });
        assert.equal(daily.status, 200, await daily.clone().text());
        fields.contextRefs = [{ kind: 'daily-items', itemIds: [(await daily.json()).items[0].id] }];
      }

      const original = '原运行第一条消息';
      const appended = `追加消息：${source}`;
      model.script({ text: '原运行的首条回应' }, { text: '已经处理追加' });
      const paused = model.pauseNextReply();
      const running = turn(original);
      try {
        const first = await Promise.race([paused.received.then(() => 'model' as const), running]);
        if (first instanceof Response) assert.fail(`原运行提前结束：${first.status} ${await first.text()}`);
        const queued = await turn(appended, fields);
        assert.equal(queued.status, 200, await queued.clone().text());
        const receipt = await queued.json();
        assert.equal(receipt.terminalOutcome, 'accepted');
        const replay = await turn(appended, fields);
        assert.equal(replay.status, 200, await replay.clone().text());
        assert.deepEqual(await replay.json(), receipt);
      } finally {
        paused.release();
        const response = await running;
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal((await response.json()).terminalOutcome, 'succeeded');
      }
      const [initial, ...subsequent] = model.takeRequests();
      assert.equal(initial?.userTexts.at(-1), original);
      assert.deepEqual(initial?.imageUrls, []);
      const appendedRequest = subsequent.find(input => input.userTexts.at(-1)?.includes(appended));
      assert.ok(appendedRequest?.userTexts.includes(original));
      if (source === '事项图') assert.ok(appendedRequest.userTexts.some(text => text.includes('附有截图的事项')));
      assert.deepEqual(appendedRequest.imageUrls, png ? [`data:image/png;base64,${png.toString('base64')}`] : []);

      const history = await request(`${work}/session`);
      assert.equal(history.status, 200, await history.clone().text());
      const { messages }: AssistantSessionPageResponse = await history.json();
      const matching = messages.filter(message => message.role === 'user' && message.text === appended);
      assert.equal(matching.length, 1);
      const [message] = matching;
      assert.ok(message);
      assert.equal(message.imageIds?.length ?? 0, png ? 1 : 0);
      if (png) {
        const [id] = message.imageIds ?? [];
        const image = await request(`${work}/images/${id}/content`);
        assert.equal(image.status, 200);
        assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
      }
      if (source === '事项图') {
        model.script({ text: '看到了历史图片' });
        const nextText = '请回顾前面的截图';
        const next = await turn(nextText);
        assert.equal(next.status, 200, await next.clone().text());
        assert.equal((await next.json()).terminalOutcome, 'succeeded');
        const requests = model.takeRequests();
        const nextRequest = requests.find(input => input.userTexts.at(-1) === nextText);
        assert.deepEqual(nextRequest?.imageUrls, png && [`data:image/png;base64,${png.toString('base64')}`],
          JSON.stringify(requests.map(input => ({ texts: input.userTexts, imageCount: input.imageUrls.length }))));
      }
    });
  }
}
