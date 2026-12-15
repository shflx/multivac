import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelSettingsService } from '../src/application/model-settings-service.js';
import { FakeModelSettingsCatalogFactory } from '../src/runtime/executors/fake-model-settings-catalog.js';

test('同模型不同档案独立声明，旧档案不自动开启，非 Responses 禁止声明', async () => {
  const profile = { profileId: 'a', displayName: 'A', provider: 'fixture', modelId: 'gpt-fixture', protocol: 'openai-responses' as const, endpoint: 'https://fixture.example/v1' };
  const settings = new ModelSettingsService({ load: async () => ({ revision: 0, commands: [], defaultProfileId: 'a', profiles: [profile] }), save: async () => {} }, new FakeModelSettingsCatalogFactory(() => true));
  await settings.save({ commandId: 'save', revision: 0, profile: { ...profile, profileId: 'b', nativeWebSearch: true } });
  assert.deepEqual((await settings.getSnapshot()).profiles.map(p => p.capabilities?.nativeWebSearch), [false, true]);
  assert.equal((await settings.getDefaultModelForNewSession())?.nativeWebSearch, undefined);
  await assert.rejects(settings.save({ commandId: 'bad', revision: 1, profile: { ...profile, protocol: 'anthropic-messages', nativeWebSearch: true } }), /Responses/u);
});
