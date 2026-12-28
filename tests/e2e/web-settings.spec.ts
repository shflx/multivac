import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

test.beforeEach(async ({ request }) => {
  await resetE2eState(request);
  const current = await (await request.get(`${fakeApiRoot}/api/web-settings`)).json();
  expect((await request.put(`${fakeApiRoot}/api/web-settings`, { data: {
    commandId: `reset-${current.revision}`, revision: current.revision, enabled: false, provider: 'deepseek', clearKey: true,
  } })).ok()).toBeTruthy();
});
async function openWeb(page: Page) {
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '能力', exact: true }).click();
  await page.getByRole('navigation', { name: '能力类型' }).getByRole('button', { name: '内置', exact: true }).click();
  await page.getByRole('list', { name: '内置能力' }).getByRole('button', { name: /网页搜索与读取/ }).click();
  await expect(page.getByRole('region', { name: '网页搜索与读取' })).toBeVisible();
  await expect(page.getByLabel('网页 API Key')).toBeEnabled();
}

test('网页配置：保存、刷新保留、关闭、移除密钥，响应不泄露秘密', async ({ page, request }, info) => {
  await openWeb(page);
  const card = page.getByRole('region', { name: '网页搜索与读取' });
  const toggle = card.getByRole('switch', { name: '启用网页能力' });
  await expect(toggle).not.toBeChecked();
  await card.getByLabel('网页 API Key').fill('e2e-private-key');
  await toggle.click();
  const saved = page.waitForResponse(response => response.url().endsWith('/api/web-settings') && response.request().method() === 'PUT');
  await card.getByRole('button', { name: '保存网页配置' }).click();
  const result = await (await saved).json();
  expect(result.enabled).toBe(true); expect(result.configured).toBe(true);
  expect(JSON.stringify(result)).not.toContain('e2e-private-key');
  await expect(card.getByLabel('网页 API Key')).toHaveValue('');
  await expect(card.getByText('已配置。留空保留现有密钥，填写新值可替换。')).toBeVisible();
  await openWeb(page);
  await expect(toggle).toBeChecked();
  await page.screenshot({ path: info.outputPath('web-settings.png'), fullPage: true });
  const baseline = await (await request.get(`${fakeApiRoot}/api/web-settings`)).json();
  const bad = await request.put(`${fakeApiRoot}/api/web-settings`, { data: { commandId: 'bad', revision: baseline.revision, enabled: true, provider: 'unknown', apiKey: 'secret' } });
  expect(bad.status()).toBe(400);
  await toggle.click();
  await card.getByRole('button', { name: '保存网页配置' }).click();
  await expect(card.getByRole('button', { name: '移除密钥' })).toBeEnabled();
  await card.getByRole('button', { name: '移除密钥' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '移除密钥', exact: true }).click();
  await expect(card.getByText('尚未配置。密钥仅保存在本实例，保存后不回显。')).toBeVisible();
  await expect(toggle).not.toBeChecked();
});

test('网页配置：其他窗口修改后保留草稿，禁止旧版本覆盖', async ({ page, request }) => {
  await openWeb(page);
  const key = page.getByLabel('网页 API Key');
  await key.fill('unsaved-key');
  const baseline = await (await request.get(`${fakeApiRoot}/api/web-settings`)).json();
  expect((await request.put(`${fakeApiRoot}/api/web-settings`, { data: { commandId: 'elsewhere', revision: baseline.revision, enabled: false, provider: 'deepseek', apiKey: 'other-key' } })).ok()).toBeTruthy();
  await expect(page.getByText('配置已在别处修改。草稿已保留，请放弃修改并刷新后重新核对。')).toBeVisible();
  await expect(key).toHaveValue('unsaved-key');
  await expect(page.getByRole('button', { name: '保存网页配置' })).toBeDisabled();
  await page.getByRole('button', { name: '放弃修改并刷新' }).click();
  await expect(key).toHaveValue('');
});

test('网页配置：保存回执丢失且自动读取返回旧快照时，手动只读核对，不重复发送密钥', async ({ page, request }) => {
  await openWeb(page);
  const previous = await (await request.get(`${fakeApiRoot}/api/web-settings`)).json();
  let writes = 0, staleReads = 0, manual = false;
  await page.route('**/api/web-settings', async route => {
    if (route.request().method() === 'PUT') {
      writes++;
      await route.fetch();
      return route.abort('failed');
    }
    if (!manual && writes > 0) {
      staleReads++;
      return route.fulfill({ json: previous });
    }
    return route.continue();
  });
  await page.getByLabel('网页 API Key').fill('unknown-result-key');
  await page.getByRole('button', { name: '保存网页配置' }).click();
  await expect.poll(() => staleReads).toBeGreaterThan(0);
  const reconcile = page.getByRole('button', { name: '核对保存结果' });
  await expect(reconcile).toBeEnabled();
  await expect(page.getByRole('alert').filter({ hasText: '保存结果待核对' })).toBeVisible();
  manual = true;
  await reconcile.click();
  await expect(page.getByText('已核对，配置已保存')).toBeVisible();
  expect(writes).toBe(1);
  await expect(page.getByLabel('网页 API Key')).toHaveValue('');
});

test('网页配置：自动核对已确认保存，迟到的回执错误不再提示重试', async ({ page }) => {
  await openWeb(page);
  let writes = 0, release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/web-settings', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes++;
    await route.fetch();
    await delayed;
    await route.abort('failed');
  });
  try {
    await page.getByLabel('网页 API Key').fill('late-response-key');
    await page.getByRole('button', { name: '保存网页配置' }).click();
    await expect(page.getByText('已核对，配置已保存')).toBeVisible();
  } finally { release(); }
  await expect(page.getByRole('button', { name: '移除密钥' })).toBeEnabled();
  await expect(page.getByText('已核对，配置已保存')).toBeVisible();
  await expect(page.getByText(/保存结果待核对/u)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '核对保存结果' })).toHaveCount(0);
  await expect(page.getByLabel('网页 API Key')).toHaveValue('');
  expect(writes).toBe(1);
});

test('网页配置：自动核对后有其他窗口修改，迟到的成功回执不能回退界面状态', async ({ page, request }) => {
  await openWeb(page);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/web-settings', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    await delayed;
    await route.fulfill({ response });
  });
  const key = page.getByLabel('网页 API Key');
  const toggle = page.getByRole('switch', { name: '启用网页能力' });
  try {
    await key.fill('delayed-save-key');
    await toggle.click();
    await page.getByRole('button', { name: '保存网页配置' }).click();
    await expect(page.getByText('已核对，配置已保存')).toBeVisible();
    const current = await (await request.get(`${fakeApiRoot}/api/web-settings`)).json();
    expect(current.enabled).toBe(true);
    expect((await request.put(`${fakeApiRoot}/api/web-settings`, { data: {
      commandId: 'clear-in-another-window', revision: current.revision, enabled: false, provider: 'deepseek', clearKey: true,
    } })).ok()).toBeTruthy();
    await expect(toggle).not.toBeChecked();
  } finally { release(); }
  await expect(key).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText('已核对，配置已保存')).toHaveCount(0);
  await expect(page.getByText('尚未配置。密钥仅保存在本实例，保存后不回显。')).toBeVisible();
  await expect(page.getByRole('button', { name: '移除密钥' })).toHaveCount(0);
});
