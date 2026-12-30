import { expect, test, type Page } from '@playwright/test';
import { escapeFromManagement, fakeApiRoot, openModelSettings, resetE2eState } from './test-state.js';

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('页面展示 service deadline 驱动的 timeout，认证仍独立且可再次检查', async ({ page, request }) => {
  await openModel(page, 'GPT Fixture');
  expect((await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'wait', timeoutMs: 200 } })).ok()).toBe(true);
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('检查超时', { exact: true })).toBeVisible();
  await expect(page.locator('.model-check-state')).toHaveAttribute('data-check-status', 'timed-out');
  await expect(page.locator('.model-availability')).toHaveText('可用');
  await expect(page.getByRole('button', { name: '取消检查', exact: true })).toHaveCount(0);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'pass', timeoutMs: 20000 } })).ok()).toBe(true);
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
});

test('异常结算读取失败的取消快照递增 revision，迟到旧 checking GET 不能回滚 invalidated', async ({ page, request }) => {
  await openModel(page, 'GPT Fixture');
  expect((await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'wait-read-failure' } })).ok()).toBe(true);
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消检查', exact: true })).toBeVisible();
  let entered!: () => void; let release!: () => void;
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let once = true;
  let oldRevision = -1;
  await page.route('**/api/model-access', async (route) => {
    if (!once) return route.continue(); once = false;
    const old = await route.fetch(); const snapshot = await old.json();
    expect(snapshot.checks[0].status).toBe('checking'); oldRevision = snapshot.accessRevision;
    entered(); await gate; await route.fulfill({ response: old });
  });
  try {
    const late = page.waitForResponse('**/api/model-access');
    await page.getByRole('button', { name: '刷新认证与连接状态', exact: true }).click(); await entry;
    const cancelled = page.waitForResponse('**/api/model-access/cancel-check');
    await page.getByRole('button', { name: '取消检查', exact: true }).click();
    const settled = await (await cancelled).json();
    expect(settled.accessRevision).toBe(oldRevision + 1);
    expect(settled.checks[0].status).toBe('invalidated');
    await expect(page.locator('.model-check-state')).toHaveAttribute('data-check-status', 'invalidated');
    release(); await (await late).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.model-check-state')).toHaveAttribute('data-check-status', 'invalidated');
    await expect(page.getByRole('button', { name: '取消检查', exact: true })).toHaveCount(0);
  } finally { release(); }
});

test('前端本地到期，同版本迟到 passed 不回滚，跨期新检查响应也显示 expired', async ({ page }) => {
  await openModel(page, 'GPT Fixture');
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
  const state = page.locator('.model-check-state');
  const oldId = await state.getAttribute('data-check-id');
  let mode: 'first' | 'held-future' | 'late-past' = 'first';
  let entered!: () => void; let release!: () => void;
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let fulfilled = 0;
  await page.route('**/api/model-access', async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const check = snapshot.checks[0];
    if (check?.status === 'passed') {
      if (mode === 'first') {
        check.expiresAt = new Date(Date.now() + 300).toISOString(); mode = 'held-future';
      } else if (mode === 'held-future') {
        entered(); await gate;
      } else if (check.checkId !== oldId) {
        check.expiresAt = new Date(Date.now() + 30).toISOString();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await route.fulfill({ response, json: snapshot }); fulfilled += 1;
  });
  try {
    await page.getByRole('button', { name: '刷新认证与连接状态', exact: true }).click();
    await expect(state).toHaveAttribute('data-check-status', 'expired');
    expect(fulfilled).toBe(1);
    await entry;
    const late = page.waitForResponse('**/api/model-access');
    release(); await (await late).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(state).toHaveAttribute('data-check-status', 'expired');
    mode = 'late-past';
    const start = page.waitForRequest((req) => req.url().endsWith('/api/model-access/check') && req.method() === 'POST');
    await page.getByRole('button', { name: '检查连接', exact: true }).click();
    const id = (await start).postDataJSON().commandId;
    await expect(state).toHaveAttribute('data-check-id', id);
    await expect(state).toHaveAttribute('data-check-status', 'expired');
    await expect(page.getByText('连接成功', { exact: true })).toHaveCount(0);
  } finally { release(); }
});

test('完整新取消快照跨 profile 重挂载后，迟到旧 GET 不回滚凭据/认证/检查', async ({ page, context, request }) => {
  await openModel(page);
  await page.getByLabel('API Key', { exact: true }).fill('compound-key');
  await page.getByRole('button', { name: '配置 API Key', exact: true }).click();
  await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeEnabled();
  const second = await context.newPage(); await openModel(second);
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'wait' } });
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消检查', exact: true })).toBeVisible();
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  let once = true;
  await page.route('**/api/model-access', async (route) => {
    if (!once) return route.continue();
    once = false;
    const old = await route.fetch(); entered(); await gate; await route.fulfill({ response: old });
  });
  try {
    const late = page.waitForResponse('**/api/model-access');
    await page.getByRole('button', { name: '刷新认证与连接状态', exact: true }).click(); await entry;
    await second.getByRole('button', { name: '刷新认证与连接状态', exact: true }).click();
    await expect(second.getByText('正在检查', { exact: true })).toBeVisible();
    await second.getByRole('button', { name: '撤销 API Key', exact: true }).click();
    await confirmRevoke(second);
    await expect(second.locator('.model-key-state')).toHaveText('未配置');
    await page.getByRole('button', { name: '取消检查', exact: true }).click();
    await expect(page.locator('.model-key-state')).toHaveText('未配置');
    await page.getByRole('button', { name: /GPT Fixture/ }).click();
    await page.getByRole('button', { name: /未认证 Fixture/ }).click();
    await expect(page.getByText('配置已变化，需重新检查', { exact: true })).toBeVisible();
    release(); await (await late).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.model-key-state')).toHaveText('未配置');
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
    await expect(page.getByText('配置已变化，需重新检查', { exact: true })).toBeVisible();
  } finally { release(); await second.close(); }
});

test('延迟默认回执不覆盖跨页撤销后新 access 认证状态', async ({ page, context }) => {
  await openModel(page);
  const second = await context.newPage(); await openModel(second);
  await second.getByLabel('API Key', { exact: true }).fill('default-key');
  await second.getByRole('button', { name: '配置 API Key', exact: true }).click();
  await expect(page.getByRole('button', { name: '设为默认', exact: true })).toBeEnabled();
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  await page.route('**/api/model-settings/default', async (route) => {
    const old = await route.fetch(); entered(); await gate; await route.fulfill({ response: old });
  });
  try {
    const late = page.waitForResponse('**/api/model-settings/default');
    await page.getByRole('button', { name: '设为默认', exact: true }).click(); await entry;
    await expect(second.locator('.model-default-pill')).toHaveText('默认');
    await second.getByRole('button', { name: '撤销 API Key', exact: true }).click();
    await confirmRevoke(second);
    await expect(second.locator('.model-availability')).toContainText('未认证');
    await expect(page.locator('.model-availability')).toContainText('未认证');
    release(); await (await late).finished();
    await expect(page.getByRole('button', { name: '编辑', exact: true })).toBeEnabled();
    await expect(page.locator('.model-default-pill')).toHaveText('默认');
    await expect(page.locator('.model-availability')).toContainText('未认证');
    await expect(page.locator('.model-key-state')).toHaveText('未配置');
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
  } finally { release(); await second.close(); }
});

test('Cloudflare 多字段 Provider 禁用单 Key 提交并解释安全原因', async ({ page, request }) => {
  const snapshot = await (await request.get(`${fakeApiRoot}/api/model-settings`)).json();
  const saved = await request.post(`${fakeApiRoot}/api/model-settings/profiles`, { data: { commandId: 'cloudflare-profile',
    revision: snapshot.revision, profile: { profileId: 'cloudflare', displayName: 'Cloudflare', provider: 'cloudflare-ai-gateway',
      modelId: 'cloudflare-test', protocol: 'openai-completions', endpoint: 'https://gateway.ai.cloudflare.com' } } });
  expect(saved.ok()).toBe(true);
  await page.goto('/'); await openModelSettings(page);
  await page.getByRole('button', { name: /Cloudflare/ }).click();
  await expect(page.locator('.model-access-panel')).toContainText('需要额外字段');
  await expect(page.getByLabel('API Key', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '配置 API Key', exact: true })).toBeDisabled();
});

test('迟到取消快照不得覆盖另一页撤销后的凭据及检查门禁', async ({ page, context, request }) => {
  await openModel(page);
  await page.getByLabel('API Key', { exact: true }).fill('late-cancel-key');
  await page.getByRole('button', { name: '配置 API Key', exact: true }).click();
  await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeEnabled();
  const second = await context.newPage(); await openModel(second);
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'wait' } });
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消检查', exact: true })).toBeVisible();
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  await page.route('**/api/model-access/cancel-check', async (route) => {
    const old = await route.fetch(); entered(); await gate; await route.fulfill({ response: old });
  });
  try {
    const late = page.waitForResponse('**/api/model-access/cancel-check');
    await page.getByRole('button', { name: '取消检查', exact: true }).click(); await entry;
    await second.getByRole('button', { name: '刷新认证与连接状态', exact: true }).click();
    await expect(second.getByRole('main', { name: '模型', exact: true }).getByText('已取消', { exact: true })).toBeVisible();
    await second.getByRole('button', { name: '撤销 API Key', exact: true }).click();
    await confirmRevoke(second);
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
    await expect(page.locator('.model-key-state')).toHaveText('未配置');
    release(); await (await late).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
    await expect(page.locator('.model-key-state')).toHaveText('未配置');
  } finally { release(); await second.close(); }
});

test('双页配置及撤销 Key 自动更新认证和检查门禁', async ({ page, context }) => {
  await openModel(page);
  const second = await context.newPage();
  try {
    await openModel(second);
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
    await second.getByLabel('API Key', { exact: true }).fill('second-page-key');
    await second.getByRole('button', { name: '配置 API Key', exact: true }).click();
    await expect(page.locator('.model-availability')).toHaveText('可用');
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeEnabled();
    await expect(second.getByRole('button', { name: '撤销 API Key', exact: true })).toBeEnabled();
    await second.getByRole('button', { name: '撤销 API Key', exact: true }).click();
    await confirmRevoke(second);
    await expect(page.locator('.model-availability')).toContainText('未认证');
    await expect(page.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
    await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  } finally { await second.close(); }
});

test('慢全量 access GET 期间快速切换 profile 不累积旧请求', async ({ page }) => {
  let activeRequests = 0;
  let maximum = 0;
  let count = 0;
  let entered!: () => void;
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  await page.route('**/api/model-access', async (route) => {
    activeRequests += 1; count += 1; maximum = Math.max(maximum, activeRequests); entered();
    try {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 1800));
      await route.fulfill({ response });
    } finally { activeRequests -= 1; }
  });
  await page.goto('/');
  await openModelSettings(page);
  await entry;
  for (const name of ['未认证 Fixture', 'Claude Fixture', 'GPT Fixture', 'Claude Fixture', '未认证 Fixture']) {
    await page.getByRole('button', { name: new RegExp(name) }).click();
  }
  await expect(page.getByLabel('API Key', { exact: true })).toBeEnabled({ timeout: 10000 });
  await expect(page.locator('.model-access-panel')).toContainText('提供方 missing-auth');
  expect(maximum).toBe(1);
  expect(count).toBeLessThanOrEqual(2);
});

async function confirmTarget(page: Page, target: string) {
  const dialog = page.getByRole('dialog', { name: '更改模型请求地址？' });
  await expect(dialog).toContainText(target);
  await dialog.getByRole('button', { name: '确认并保存' }).click();
}

async function changeProvider(page: Page) {
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('提供方').fill('fixture-anthropic');
  await page.getByRole('button', { name: /^协议：/ }).click();
  await page.getByRole('option', { name: /^Anthropic Messages/ }).click();
  await page.getByLabel('模型 ID').fill('claude-fixture');
  await page.getByLabel('API 端点').fill('https://anthropic.fixture.example');
  const saved = page.waitForResponse((response) => response.url().endsWith('/api/model-settings/profiles') && response.ok());
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await confirmTarget(page, 'fixture-anthropic（https://anthropic.fixture.example）');
  return (await saved).json();
}

test('保存提供方后同步双页目标和认证，清空旧 Key，手动检查只请求一次', async ({ page, context }) => {
  await openModel(page);
  const second = await context.newPage();
  try {
    await openModel(second);
    const checks: unknown[] = [];
    for (const window of [page, second]) {
      window.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith('/api/model-access/check')) checks.push(req.postDataJSON());
      });
    }
    const input = page.getByLabel('API Key', { exact: true });
    await input.fill('old-endpoint-key');
    await second.getByRole('button', { name: '编辑', exact: true }).click();
    await second.getByLabel('API 端点').fill('http://127.0.0.1:11434/v2');
    await second.getByRole('button', { name: '保存', exact: true }).click();
    await confirmTarget(second, 'missing-auth（http://127.0.0.1:11434/v2）');
    await expect(page.locator('.model-key-target')).toContainText('http://127.0.0.1:11434/v2');
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('');

    await input.fill('old-provider-key');
    const config = await changeProvider(second);
    const target = '提供方 fixture-anthropic · https://anthropic.fixture.example';
    await expect(second.locator('.model-key-target')).toHaveText(target);
    await expect(second.getByLabel('API Key', { exact: true })).toBeEnabled();
    await expect(page.locator('.model-key-target')).toHaveText(target);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('');
    await expect(page.getByRole('button', { name: '确认当前配置', exact: true })).toHaveCount(0);
    await input.fill('new-provider-key');
    const configure = page.getByRole('button', { name: '配置 API Key', exact: true });
    await expect(configure).toHaveAccessibleDescription(target);
    const submitted = page.waitForRequest((req) => req.url().endsWith('/api-key') && req.method() === 'POST');
    await configure.click();
    expect((await submitted).postDataJSON()).toMatchObject({
      revision: config.revision, profileId: 'fixture-missing-auth', apiKey: 'new-provider-key',
    });
    const check = page.getByRole('button', { name: '检查连接', exact: true });
    await expect(check).toBeEnabled();
    expect(checks).toHaveLength(0);
    await check.click();
    await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ revision: config.revision, profileId: 'fixture-missing-auth' });
  } finally { await second.close(); }
});

test('撤销弹窗打开后提供方变化，旧确认不能撤销新目标', async ({ page, context }) => {
  const second = await context.newPage();
  try {
    await openModel(second, 'Claude Fixture');
    await second.getByLabel('API Key', { exact: true }).fill('provider-b-key');
    await second.getByRole('button', { name: '配置 API Key', exact: true }).click();
    await expect(second.getByRole('button', { name: '撤销 API Key', exact: true })).toBeEnabled();
    await openModel(page);
    await page.getByLabel('API Key', { exact: true }).fill('provider-a-key');
    await page.getByRole('button', { name: '配置 API Key', exact: true }).click();
    const revoke = page.getByRole('button', { name: '撤销 API Key', exact: true });
    await revoke.click();
    await expect(revokeCard(page)).toContainText('提供方 missing-auth');
    let revokes = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/revoke-api-key')) revokes += 1;
    });
    await second.getByRole('button', { name: /未认证 Fixture/ }).click();
    await changeProvider(second);
    await expect(page.locator('.model-key-state')).toHaveText('已配置'); await expect(page.locator('.model-key-target')).toContainText('fixture-anthropic');
    await confirmRevoke(page);
    await expect(page.getByRole('alert')).toContainText('撤销未提交');
    expect(revokes).toBe(0);
    await revoke.click();
    await expect(revokeCard(page)).toContainText('提供方 fixture-anthropic');
    await confirmRevoke(page);
    await expect(page.locator('.model-key-state')).not.toHaveText('已配置'); await expect(page.locator('.model-key-target')).toContainText('fixture-anthropic');
    expect(revokes).toBe(1);
  } finally { await second.close(); }
});

test('慢于轮询间隔的响应仍更新状态且始终单在途', async ({ page }) => {
  let concurrent = 0;
  let maximum = 0;
  let completed = 0;
  await page.route('**/api/model-access', async (route) => {
    concurrent += 1; maximum = Math.max(maximum, concurrent);
    try {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({ response });
      completed += 1;
    } finally { concurrent -= 1; }
  });
  await openModel(page, 'GPT Fixture');
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接成功', { exact: true })).toBeVisible({ timeout: 15000 });
  expect(completed).toBeGreaterThanOrEqual(2);
  expect(maximum).toBe(1);
});

function revokeCard(page: Page) {
  return page.getByRole('dialog', { name: '撤销 API Key？' });
}

/** 撤销 API Key 经确认卡确认。 */
async function confirmRevoke(page: Page) {
  await revokeCard(page).getByRole('button', { name: '撤销', exact: true }).click();
  await expect(revokeCard(page)).toHaveCount(0);
}

async function openModel(page: Page, name = '未认证 Fixture') {
  await page.goto('/');
  await openModelSettings(page);
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await expect(page.getByLabel('API Key', { exact: true })).toBeEnabled();
}
test('一次性 password 录入提交后清空，不回显已有 Key，撤销后认证和检查状态更新', async ({ page }) => {
  await openModel(page);
  const input = page.getByLabel('API Key', { exact: true });
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill('e2e-private-key');
  await page.getByRole('button', { name: '配置 API Key', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(page.locator('.model-key-state')).toHaveText('已配置'); await expect(page.locator('.model-key-target')).toContainText('missing-auth');
  await expect(page.locator('.model-availability')).toHaveText('可用');
  await page.reload();
  await openModelSettings(page);
  await page.getByRole('button', { name: /未认证 Fixture/ }).click();
  await expect(input).toHaveValue('');
  await expect(page.locator('.model-key-state')).toHaveText('已配置'); await expect(page.locator('.model-key-target')).toContainText('missing-auth');
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '撤销 API Key', exact: true }).click();
  await confirmRevoke(page);
  await expect(page.locator('.model-key-state')).toHaveText('未配置');
  await expect(page.locator('.model-availability').getByText('未认证', { exact: true })).toBeVisible();
  await expect(page.getByText('配置已变化，需重新检查', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  expect(await page.locator('body').innerText()).not.toContain('e2e-private-key');
});

test('错误结果仍清空输入，未知结果只查询安全原命令而不重发 Key', async ({ page }) => {
  await openModel(page);
  let posts = 0;
  let committedId = '';
  await page.route('**/api/model-access/api-key', async (route) => {
    posts += 1;
    committedId = route.request().postDataJSON().commandId;
    await route.fetch();
    await route.abort('failed');
  });
  await page.getByLabel('API Key', { exact: true }).fill('unknown-private-key');
  await page.getByRole('button', { name: '配置 API Key', exact: true }).click();
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: '查询原命令结果' })).toBeVisible();
  const query = page.waitForRequest((request) => request.url().endsWith(`/commands/${committedId}`));
  await page.getByRole('button', { name: '查询原命令结果' }).click();
  await query;
  await expect(page.getByText('原命令结果已确认。')).toBeVisible();
  expect(posts).toBe(1);
  await page.unroute('**/api/model-access/api-key');
  await page.route('**/api/model-access/api-key', (route) => route.fulfill({ status: 409,
    contentType: 'application/json', body: JSON.stringify({ error: { code: 'ACCESS_CONFLICT' } }) }));
  await page.getByLabel('API Key', { exact: true }).fill('conflicting-private-key');
  await page.getByRole('button', { name: '更换 API Key', exact: true }).click();
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  await expect(page.getByRole('alert')).toContainText('状态已更新');
});

test('保存后认证读取失败保留已保存配置，并可重试读取', async ({ page }) => {
  await openModel(page, 'GPT Fixture');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('显示名称').fill('重命名 Fixture');
  let readable = false;
  await page.route('**/api/model-access', (route) => readable ? route.continue() : route.fulfill({ status: 503, json: {} }));
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('heading', { name: '重命名 Fixture' })).toBeVisible();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByText('认证状态待刷新。', { exact: true })).toBeVisible();
  const retry = page.getByRole('button', { name: '重试读取认证状态' });
  await expect(retry).toBeVisible();
  readable = true;
  await retry.click();
  await expect(page.locator('.model-availability')).toHaveText('可用');
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '重命名 Fixture' })).toBeVisible();
});

test('检查失败与认证分离，支持取消/离开、过期和配置变化失效', async ({ page, request }) => {
  await openModel(page, 'GPT Fixture');
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'fail' } });
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接失败', { exact: true })).toBeVisible();
  await expect(page.locator('.model-availability')).toHaveText('可用');
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'wait' } });
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('正在检查', { exact: true })).toBeVisible();
  await escapeFromManagement(page);
  await openModelSettings(page);
  await page.getByRole('button', { name: '取消检查', exact: true }).click();
  await expect(page.getByRole('main', { name: '模型', exact: true }).getByText('已取消', { exact: true })).toBeVisible();
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { behavior: 'pass' } });
  await page.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
  await request.post(`${fakeApiRoot}/api/__e2e/model-access`, { data: { advanceMs: 300_001 } });
  await expect(page.getByText('上次检查已过期', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('显示名称').fill('Changed Fixture');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('配置已变化，需重新检查', { exact: true })).toBeVisible();
});

test('侧栏把页面挤窄时凭据面板可操作且无横向溢出，离开管理页清空未提交密码', async ({ page }) => {
  // 宽屏中最窄的一档（窄屏不显示管理页），再打开侧栏，模型页只剩两百多像素宽。
  await page.setViewportSize({ width: 800, height: 844 });
  await openModel(page, 'GPT Fixture');
  await page.keyboard.press('ControlOrMeta+J');
  await expect(page.locator('.multivac-sidebar')).toBeVisible();
  const input = page.getByLabel('API Key', { exact: true });
  await input.scrollIntoViewIfNeeded();
  await input.fill('not-submitted-private-key');
  const width = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
  expect(width.content).toBeLessThanOrEqual(width.viewport);
  expect(await page.getByRole('main', { name: '模型' }).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  // 第一下 Esc 收起侧栏，第二下离开管理。
  await escapeFromManagement(page);
  await expect(page.locator('.multivac-sidebar')).toBeHidden();
  await escapeFromManagement(page);
  await openModelSettings(page);
  await expect(input).toHaveValue('');
  await input.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/model-access-mobile.png' });
});

test('API Key 按钮随状态变化：未保存时只有“配置”，保存后为“更换”并出现“撤销”；连接检查状态在左、按钮在右', async ({ page }) => {
  await openModel(page);
  const section = page.locator('.model-key-section');
  const input = page.getByLabel('API Key', { exact: true });
  await expect(section.getByRole('heading', { name: 'API Key', level: 3 })).toBeVisible();
  await expect(page.getByLabel('一次性 API Key')).toHaveCount(0);
  await expect(section.locator('.model-key-state')).toHaveText('未配置');
  await expect(section.locator('.model-key-target')).toContainText('missing-auth');
  await expect(input).toHaveAttribute('placeholder', '输入 API Key');
  await expect(section.locator('.model-key-form').getByRole('button')).toHaveText(['配置']);
  await expect(section.getByRole('button', { name: '配置 API Key' })).toBeDisabled();

  await input.fill('button-state-key');
  await section.getByRole('button', { name: '配置 API Key' }).click();
  await expect(section.locator('.section-title').getByRole('status')).toHaveText('已保存');
  await expect(section.locator('.model-key-state')).toHaveText('已配置');
  await expect(section.locator('.model-key-form').getByRole('button')).toHaveText(['更换', '撤销']);
  await expect(section.getByRole('button', { name: '更换 API Key' })).toBeDisabled();
  await expect(section.getByRole('button', { name: '撤销 API Key' })).toBeEnabled();
  await expect(input).toHaveAttribute('placeholder', '输入新的 API Key 以更换');

  // 连接检查：一行，状态在左、按钮在右；下方写检查规则。
  const row = page.locator('.model-check-row');
  const state = row.locator('.model-check-state');
  const check = row.getByRole('button', { name: '检查连接', exact: true });
  await expect(state).toHaveText('尚未检查');
  const stateBox = (await state.boundingBox())!;
  const checkBox = (await check.boundingBox())!;
  expect(stateBox.x + stateBox.width).toBeLessThan(checkBox.x);
  expect(Math.abs((stateBox.y + stateBox.height / 2) - (checkBox.y + checkBox.height / 2))).toBeLessThan(4);
  expect(checkBox.x + checkBox.width).toBeCloseTo((await row.boundingBox())!.x + (await row.boundingBox())!.width, 0);
  await expect(row.getByRole('button', { name: '刷新认证与连接状态' })).toBeVisible();
  // 检查规则收进标题旁的说明气泡，正文不常驻。
  await expect(page.locator('.model-check-section .section-hint')).toHaveCount(0);
  await expect(page.locator('.model-check-section .info-tip-bubble')).toHaveText(
    '检查按已保存的配置实际连接一次，结果 5 分钟内有效；可用状态按配置与认证自动判断，不以检查结果为准。');
  await check.click();
  await expect(state).toContainText('连接成功');
  await expect(state).toHaveClass(/ok/);
  await expect(state.locator('time')).toHaveCount(1);
  await expect(state.locator('time')).toHaveAttribute('title', /结果有效至/);

  await section.getByRole('button', { name: '撤销 API Key' }).click();
  await confirmRevoke(page);
  await expect(section.locator('.model-key-form').getByRole('button')).toHaveText(['配置']);
  await expect(section.locator('.section-title').getByRole('status')).toHaveText('已保存');

  // 没有在这里保存 Key、但 Pi 已通过其他方式认证：如实说明，同样没有“撤销”。
  await page.getByRole('button', { name: /GPT Fixture/ }).click();
  await expect(section.locator('.model-key-state')).toHaveText('已通过其他方式认证');
  await expect(section.locator('.model-key-target')).toContainText('fixture');
  await expect(section.getByRole('button', { name: '撤销 API Key' })).toHaveCount(0);
});
