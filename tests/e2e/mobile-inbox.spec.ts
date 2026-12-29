import { expect, test, type Page } from '@playwright/test';
import { openCreationDialog, openPanel, pullInbox, resetE2eState } from './test-state.js';

/** 仅替换登录身份；Inbox 的读取、草稿和决定均走真实服务。真实 Cookie 与门禁另由 HTTP 回归覆盖。 */
async function remoteLogin(page: Page, width = 390) {
  await page.setViewportSize({ width, height: 844 });
  let authenticated = false;
  await page.route('**/api/access', route => route.fulfill({ json: { kind: 'remote', authenticated, loginEnabled: true } }));
  await page.route('**/api/access/login', route => { authenticated = true; return route.fulfill({ json: { ok: true } }); });
  await page.goto('/');
  await page.getByLabel('访问 token').fill('browser-fixture-token');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
}
const drawer = (page: Page) => page.getByRole('region', { name: 'Inbox', exact: true });
const tabs = (page: Page) => page.getByRole('navigation', { name: '手机导航' });
const pending = (page: Page, count: number) => tabs(page).getByRole('button', { name: count ? `Inbox ${count}` : 'Inbox', exact: true });

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('局域网 HTTP 缺少 randomUUID 时仍可经手机 Inbox 单次授权', async ({ page, context }, info) => {
  await page.goto('/');
  const phone = await context.newPage();
  try {
    await phone.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined }));
    const errors: string[] = []; phone.on('pageerror', error => errors.push(error.message));
    const paths: string[] = []; phone.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) paths.push(path); });
    await remoteLogin(phone);
    await expect(pending(phone, 0)).toBeVisible();
    await page.getByLabel('Multivac 草稿').fill('越界读取场景');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toBeVisible();
    await expect(pending(phone, 1)).toBeVisible({ timeout: 10000 });
    await pending(phone, 1).click();
    await drawer(phone).getByRole('button').filter({ hasText: '是否允许 read 访问' }).click();
    await expect(drawer(phone).getByRole('radio', { name: /仅这一次/ })).toBeChecked();
    await expect(drawer(phone).getByRole('radio', { name: /当前会话|当前项目/ })).toHaveCount(0);
    for (const name of ['拒绝', '允许并继续']) {
      const action = drawer(phone).getByRole('button', { name, exact: true });
      await expect(action).toBeInViewport();
      expect((await action.boundingBox())?.height).toBeGreaterThanOrEqual(48);
    }
    await phone.screenshot({ path: info.outputPath('01-authorization-390.png'), animations: 'disabled' });
    // 远程入口只显示来源名称，不提供跳转。
    await expect(drawer(phone).getByRole('button', { name: '返回来源会话' })).toHaveCount(0);
    await drawer(phone).getByRole('button', { name: '允许并继续', exact: true }).click();
    await expect(drawer(phone).locator('.mobile-inbox-receipt')).toContainText('已批准');
    await expect(drawer(phone).locator('.inbox-item')).toHaveCount(0);
    await expect(pending(phone, 0)).toBeVisible();
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toContainText('已批准');
    await phone.screenshot({ path: info.outputPath('02-approved-390.png'), animations: 'disabled' });
    await page.getByLabel('Multivac 草稿').fill('越界读取场景');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(pending(phone, 1)).toBeVisible({ timeout: 10000 });
    await drawer(phone).getByRole('button').filter({ hasText: '是否允许 read 访问' }).click();
    await drawer(phone).getByRole('button', { name: '拒绝', exact: true }).click();
    await expect(drawer(phone).locator('.mobile-inbox-receipt')).toContainText('拒绝');
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toContainText('拒绝');
    expect(paths.filter(path => /^\/api\/(tasks|task-requests|projects|workspaces|sessions\/[^/]+\/session|artifacts)(\/|$)/.test(path))).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await phone.close(); }
});

test('手机 Inbox 保存修改草稿、刷新恢复、提交后保留回执且重新进入清空', async ({ page, context, request }, info) => {
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: '新建任务', exact: true }).first().click();
  const create = page.getByRole('dialog', { name: '创建任务', exact: true });
  await create.getByLabel('任务名称', { exact: true }).fill('手机验收任务');
  await create.getByLabel('目标说明', { exact: true }).fill('核对手机端修改意见');
  await create.getByLabel('完成后需要我验收', { exact: true }).check();
  const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/tasks');
  await create.getByRole('button', { name: '创建任务', exact: true }).click();
  const { task } = await (await response).json(); await expect(create).toBeHidden();
  await openPanel(page, 'workspace'); await openCreationDialog(page);
  const session = page.getByRole('dialog', { name: '新建会话', exact: true });
  await session.getByLabel('会话名称').fill('手机验收来源');
  await session.getByRole('button', { name: '创建', exact: true }).click();
  const panel = page.getByRole('region').filter({ has: page.getByRole('heading', { name: '手机验收来源', exact: true }) }).last();
  await panel.getByLabel('Multivac 草稿').fill(`内部工具：complete_task ${JSON.stringify({ taskId: task.taskId, revision: task.revision, summary: '已整理报告，请核对来源日期。' })}`);
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  await pullInbox(request);
  const phone = await context.newPage();
  try {
    await remoteLogin(phone, 320);
    await pending(phone, 1).click();
    await drawer(phone).getByRole('button').filter({ hasText: '手机验收任务' }).click();
    await expect(drawer(phone).getByText('无附带文件成果，请根据上方说明直接确认验收。', { exact: true })).toBeVisible();
    await drawer(phone).getByRole('button', { name: '提出修改', exact: true }).click();
    const answer = drawer(phone).getByRole('textbox', { name: '修改意见' });
    await answer.fill('请补充来源日期和版本。');
    const saved = phone.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/state'));
    await expect(answer).toHaveValue('请补充来源日期和版本。'); await saved;
    await phone.setViewportSize({ width: 320, height: 480 });
    await answer.click();
    await expect(drawer(phone).getByRole('button', { name: '提交修改意见', exact: true })).toBeInViewport();
    await phone.screenshot({ path: info.outputPath('03-feedback-320.png'), animations: 'disabled' });
    await phone.reload();
    await pending(phone, 1).click();
    await drawer(phone).getByRole('button').filter({ hasText: '手机验收任务' }).click();
    await drawer(phone).getByRole('button', { name: '提出修改', exact: true }).click();
    await expect(answer).toHaveValue('请补充来源日期和版本。');
    await drawer(phone).getByRole('button', { name: '提交修改意见', exact: true }).click();
    await expect(drawer(phone)).toContainText('回应已保存：请补充来源日期和版本。');
    await phone.screenshot({ path: info.outputPath('04-feedback-receipt-320.png'), animations: 'disabled' });
    await tabs(phone).getByRole('button', { name: '对话', exact: true }).click();
    await pending(phone, 0).click();
    await expect(drawer(phone)).toContainText('全部处理完毕');
  } finally { await phone.close(); }
});

test('远程 Inbox 空状态在桌面两种视口保持可关闭', async ({ page }, info) => {
  await remoteLogin(page, 1440);
  const desktopDrawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  for (const [width, height] of [[1440, 900], [1280, 720]] as const) {
    await page.setViewportSize({ width, height });
    const trigger = page.getByRole('button', { name: 'Inbox，0 项待处理', exact: true });
    // 从键盘打开时核对焦点返回。WebKit 的鼠标点击不会聚焦按钮。
    await trigger.press('Enter'); await expect(desktopDrawer).toContainText('全部处理完毕');
    await page.screenshot({ path: info.outputPath(`05-empty-${width}.png`), animations: 'disabled' });
    // 键盘打开后焦点所在按钮会显示提示，第一次 Esc 只收起提示。
    await expect(page.getByRole('tooltip')).toBeVisible();
    await page.keyboard.press('Escape'); await expect(page.getByRole('tooltip')).toHaveCount(0);
    await page.keyboard.press('Escape'); await expect(desktopDrawer).toBeHidden(); await expect(trigger).toBeFocused();
  }
});

test('手机决定响应丢失时只读核对，核对前禁用再次决定', async ({ page }) => {
  await remoteLogin(page);
  await page.getByLabel('Multivac 草稿').fill('越界读取场景');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await pending(page, 1).click({ timeout: 10000 });
  await drawer(page).locator('.inbox-item').click();
  let decisions = 0;
  await page.route('**/api/inbox/*/decision', route => { decisions++; return route.abort('connectionreset'); });
  await drawer(page).getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(drawer(page).getByRole('alert')).toHaveText('结果待核对');
  await expect(drawer(page).getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0);
  const reading = page.waitForResponse(response => new URL(response.url()).pathname === '/api/inbox' && response.request().method() === 'GET');
  await drawer(page).getByRole('button', { name: '刷新核对结果' }).click();
  expect((await reading).ok()).toBe(true);
  expect(decisions).toBe(1);
});
