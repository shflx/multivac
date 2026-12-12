import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelSettingsService } from '../src/application/model-settings-service.js';
import { PiModelSettingsCatalogFactory } from '../src/runtime/executors/pi-model-settings-catalog.js';
import { createPiRequestRuntime } from '../src/runtime/executors/pi-request-runtime.js';
import { completePiText } from '../src/runtime/executors/pi-text-completion.js';
import { FileModelSettingsStore } from '../src/storage/file-model-settings-store.js';
import { startScriptedModel } from './fixtures/scripted-model.js';

process.env.PI_OFFLINE = '1';

test('日常图片分析：重启读取默认配置，仅显式支持的目录外模型向本机端点发送图片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-daily-input-'));
  const server = await startScriptedModel();
  const authPath = join(root, 'auth.json');
  const path = join(root, 'model-settings.json');
  const profile = { profileId: 'alias', displayName: 'Alias', provider: 'local', modelId: 'vision-alias',
    protocol: 'openai-completions', endpoint: server.endpoint } as const;
  const open = async () => {
    const settings = new ModelSettingsService(new FileModelSettingsStore(path), new PiModelSettingsCatalogFactory({ authPath, candidateRoot: root }));
    await settings.initialize();
    return settings;
  };
  try {
    await writeFile(authPath, JSON.stringify({ local: { type: 'api_key', key: 'local-test-only' } }), { mode: 0o600 });
    await writeFile(path, JSON.stringify({ revision: 0, profiles: [profile], defaultProfileId: profile.profileId, commands: [] }));
    let settings = await open();
    assert.equal((await settings.getSnapshot()).profiles[0]?.imageInput, 'auto');
    for (const imageInput of ['enabled', 'disabled', 'auto'] as const) {
      await settings.save({ commandId: imageInput, revision: (await settings.getSnapshot()).revision, profile: { ...profile, imageInput } });
      settings = await open();
      const saved = (await settings.getSnapshot()).profiles[0]!;
      assert.equal(saved.imageInput, imageInput);
      assert.equal(saved.capabilities?.source, 'pi-default');
      assert.equal(saved.capabilities?.input.includes('image'), imageInput === 'enabled');
      const model = await settings.getDefaultModelForNewSession();
      assert.ok(model);
      const analyze = () => completePiText({ thinkingLevel: 'off', ...model }, 'local test', 'inspect', AbortSignal.timeout(5000),
        { agentDir: root, authPath, temporaryRoot: root }, [{ id: 'test', mimeType: 'image/png', data: 'AA==' }]);
      if (imageInput === 'enabled') {
        server.script({ text: 'ok' });
        assert.equal(await analyze(), 'ok');
        assert.deepEqual(server.takeRequests().map(request => request.imageUrls), [['data:image/png;base64,AA==']]);
      } else {
        await assert.rejects(analyze(), /未声明支持图片输入/);
        assert.deepEqual(server.takeRequests(), []);
      }
    }
    assert.equal(JSON.parse(await readFile(path, 'utf8')).profiles[0].imageInput, undefined);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test('图片覆盖：同名配置独立，真实 Pi 目录与请求运行时一致，自动恢复目录或仅文本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-input-'));
  try {
    const authPath = join(root, 'auth.json');
    await writeFile(authPath, '{}');
    const factory = new PiModelSettingsCatalogFactory({ authPath, candidateRoot: root });
    const profile = { provider: 'local', modelId: 'alias', displayName: 'Alias', protocol: 'openai-responses', endpoint: 'https://models.example/v1' } as const;
    for (const target of [profile, { ...profile, provider: 'openai', modelId: 'gpt-5', endpoint: null }]) {
      const variants = (['enabled', 'disabled', 'auto'] as const).map(imageInput => ({ ...target, profileId: imageInput, imageInput }));
      const { capabilities } = await (await factory.create(variants)).inspect(variants);
      for (const variant of variants) {
        const manual = variant.imageInput === 'auto' ? undefined : variant.imageInput === 'enabled';
        const expected = (manual ?? (target.provider === 'openai')) ? ['text', 'image'] : ['text'];
        assert.deepEqual(capabilities.get(variant.profileId)?.input, expected);
        const runtime = await createPiRequestRuntime({ ...target, source: 'controlled', thinkingLevel: 'off',
          ...(manual === undefined ? {} : { imageInput: manual }) }, { agentDir: root, temporaryRoot: root });
        assert.deepEqual(runtime.getModel(target.provider, target.modelId)?.input, expected);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
