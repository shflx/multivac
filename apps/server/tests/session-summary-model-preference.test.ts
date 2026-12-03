import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferencesService } from '../src/application/preferences-service.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

test('会话摘要模型默认跟随当前会话，支持更新、损坏值容错与订阅通知', () => {
  const values = new Map<string, unknown>([['recentDays', 3], ['showDailyQuote', true]]);
  const repository = {
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => { values.set(key, value); },
    clearForTest: () => values.clear(),
  };
  const service = new PreferencesService(repository);
  assert.equal(service.get().sessionSummaryModelProfileId, null);

  const changed: Array<string | null> = [];
  service.onChanged((preferences) => changed.push(preferences.sessionSummaryModelProfileId ?? null));

  const updated = service.update({ sessionSummaryModelProfileId: 'fast-mini' });
  assert.equal(updated.sessionSummaryModelProfileId, 'fast-mini');
  assert.equal(updated.recentDays, 3);
  assert.equal(updated.showDailyQuote, true);
  assert.equal(new PreferencesService(repository).get().sessionSummaryModelProfileId, 'fast-mini');

  // 写入其他偏好不覆盖会话摘要模型。
  service.update({ recentDays: 7 });
  assert.equal(service.get().sessionSummaryModelProfileId, 'fast-mini');

  // 存储损坏时平滑回退为 null。
  values.set('sessionSummaryModelProfileId', 'invalid/model');
  assert.equal(service.get().sessionSummaryModelProfileId, null);

  // 恢复默认（null）并验证通知序列。
  service.update({ sessionSummaryModelProfileId: null });
  assert.equal(service.get().sessionSummaryModelProfileId, null);
  assert.deepEqual(changed, ['fast-mini', 'fast-mini', null]);
});

test('会话摘要模型在 SQLite 重开后保留，resetForTest 恢复默认 null', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-summary-model-sqlite-'));
  const path = join(root, 'preferences.sqlite');
  let store = new SqliteAssistantStore(path);
  try {
    assert.equal(new PreferencesService(store.preferences).get().sessionSummaryModelProfileId, null);
    new PreferencesService(store.preferences).update({ sessionSummaryModelProfileId: 'cheap-summary' });
    store.close();
    store = new SqliteAssistantStore(path);
    const service = new PreferencesService(store.preferences);
    assert.equal(service.get().sessionSummaryModelProfileId, 'cheap-summary');
    service.resetForTest();
    assert.equal(service.get().sessionSummaryModelProfileId, null);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('/api/preferences 支持读取、更新、校验与重置会话摘要模型', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-summary-model-api-'));
  const environment = { ...testApplicationEnvironment(root), MULTIVAC_E2E_CONTROL: '1' };
  let app = createMultivacApplication(environment);
  const serve = async () => {
    await app.ready;
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(app.server.address() as import('node:net').AddressInfo).port}`;
  };
  const close = async () => {
    app.server.closeAllConnections();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await app.close();
  };
  const patch = async (endpoint: string, body: unknown) => {
    return fetch(`${endpoint}/api/preferences`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  };
  try {
    let endpoint = await serve();
    const initial = (await (await fetch(`${endpoint}/api/preferences`)).json()).preferences;
    assert.equal(initial.sessionSummaryModelProfileId, null);

    const ok = await patch(endpoint, { sessionSummaryModelProfileId: 'fast-mini' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).preferences.sessionSummaryModelProfileId, 'fast-mini');

    // 重启后仍可读出（即使该 profileId 并不在模型设置中，也不破坏偏好读取）。
    await close();
    app = createMultivacApplication(environment);
    endpoint = await serve();
    assert.equal((await (await fetch(`${endpoint}/api/preferences`)).json()).preferences.sessionSummaryModelProfileId, 'fast-mini');

    // 非法格式返回 400 且带中文错误说明。
    for (const bad of ['', 'bad/id', 123, true]) {
      const invalid = await patch(endpoint, { sessionSummaryModelProfileId: bad });
      assert.equal(invalid.status, 400);
      const errorBody = await invalid.json();
      assert.match(errorBody.error.message, /会话摘要模型/);
    }

    // 显式置为 null 恢复默认。
    const cleared = await patch(endpoint, { sessionSummaryModelProfileId: null });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).preferences.sessionSummaryModelProfileId, null);

    // E2E reset 恢复默认。
    await patch(endpoint, { sessionSummaryModelProfileId: 'fast-mini' });
    assert.equal((await fetch(`${endpoint}/api/__e2e/reset`, { method: 'POST' })).status, 200);
    assert.equal((await (await fetch(`${endpoint}/api/preferences`)).json()).preferences.sessionSummaryModelProfileId, null);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});
