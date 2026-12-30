import { expect, type Page, type APIRequestContext } from '@playwright/test';
import { test } from '../../apps/web/tests/device-browser.js';
import { openCreationDialog, openPanel } from './test-state.js';

async function pullInbox(request: APIRequestContext, local: string) {
  await expect.poll(async () => (await (await request.get(`${local}/api/inbox`)).json()).pendingCount).toBe(1);
  const { pull, pendingCount } = await (await request.get(`${local}/api/inbox?view=cycle&status=all`)).json();
  // 即时可见的授权无需拉取，重复拉取会被拒绝。
  if (!pull.hasUnpulled) { expect(pendingCount).toBe(1); return; }
  expect((await request.post(`${local}/api/inbox/pull`, { headers: { origin: local }, data: { revision: pull.revision } })).ok()).toBe(true);
}
const drawer = (page: Page) => page.locator('.device-page:visible .dt-page:visible');
const tabs = (page: Page) => page.getByRole('navigation', { name: '主导航' });
const pending = (page: Page, count: number) => tabs(page).getByRole('button', { name: count ? `Inbox，${count} 项待处理` : 'Inbox', exact: true });

test.use({ trace: 'off' });

test('局域网 HTTP 缺少 randomUUID 时仍可经手机 Inbox 单次授权', async ({ page, context, request, instance }, info) => {
  await page.goto(instance.local);
  const phone = await context.newPage();
  try {
    await phone.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined }));
    const errors: string[] = []; phone.on('pageerror', error => errors.push(error.message));
    const paths: string[] = []; phone.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) paths.push(path); });
    await instance.connect(phone);
    await expect(pending(phone, 0)).toBeVisible();
    await page.getByLabel('Multivac 草稿').fill('越界读取场景');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toBeVisible();
    await pullInbox(request, instance.local);
    await expect(pending(phone, 1)).toBeVisible({ timeout: 10000 });
    await pending(phone, 1).click();
    await drawer(phone).getByRole('button').filter({ hasText: '是否允许 read 访问' }).click();
    await expect(drawer(phone).getByRole('button', { name: '仅允许这一次' })).toBeEnabled();
    await expect(drawer(phone).getByRole('radio', { name: /当前会话|当前项目/ })).toHaveCount(0);
    for (const name of ['拒绝', '仅允许这一次']) {
      const action = drawer(phone).getByRole('button', { name, exact: true });
      await expect(action).toBeInViewport();
      expect((await action.boundingBox())?.height).toBeGreaterThanOrEqual(48);
    }
    await phone.screenshot({ path: info.outputPath('01-authorization-390.png'), animations: 'disabled' });
    // 来源跳转由对象权限决定，不能提供长期授权。
    await expect(drawer(phone).getByRole('button', { name: /当前会话授权|当前项目授权|始终允许/ })).toHaveCount(0);
    await drawer(phone).getByRole('button', { name: '仅允许这一次', exact: true }).click();
    await expect(drawer(phone).getByRole('status')).toContainText('已批准');
    await drawer(phone).getByRole('button', { name: '返回列表' }).click();
    await expect(drawer(phone).getByText('全部处理完毕')).toBeVisible();
    await expect(pending(phone, 0)).toBeVisible();
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toContainText('已批准');
    await phone.screenshot({ path: info.outputPath('02-approved-390.png'), animations: 'disabled' });
    await page.getByLabel('Multivac 草稿').fill('越界读取场景');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await pullInbox(request, instance.local);
    await expect(pending(phone, 1)).toBeVisible({ timeout: 10000 });
    await drawer(phone).getByRole('button').filter({ hasText: '是否允许 read 访问' }).click();
    await drawer(phone).getByRole('button', { name: '拒绝', exact: true }).click();
    await expect(drawer(phone).getByRole('status')).toContainText('拒绝');
    await expect(page.getByRole('region', { name: /^工具授权：/ }).last()).toContainText('拒绝');
    expect(paths.filter(path => /^\/api\/(task-requests|projects|workspaces|terminals|runs|artifacts)(\/|$)/.test(path))).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await phone.close(); }
});

test('手机 Inbox 保存修改草稿、刷新恢复、提交后保留回执且重新进入清空', async ({ page, context, request, instance }, info) => {
  await page.goto(instance.local); await openPanel(page, 'management');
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
  await pullInbox(request, instance.local);
  const phone = await context.newPage();
  try {
    await instance.connect(phone, 320);
    await pending(phone, 1).click();
    await drawer(phone).getByRole('button').filter({ hasText: '手机验收任务' }).click();
    await expect(drawer(phone).getByText('没有附带文件成果，请根据上方说明验收。', { exact: true })).toBeVisible();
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
    await drawer(phone).getByRole('button', { name: '返回列表' }).click();
    await tabs(phone).getByRole('button', { name: 'Multivac', exact: true }).click();
    await pending(phone, 0).click();
    await expect(drawer(phone)).toContainText('全部处理完毕');
  } finally { await phone.close(); }
});

test('本机 Inbox 空状态在桌面两种视口保持可关闭', async ({ page, instance }, info) => {
  await page.goto(instance.local);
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

test('手机决定响应丢失时只读核对，核对前禁用再次决定', async ({ page, request, instance }) => {
  await instance.connect(page);
  await page.getByLabel('发送消息给 Multivac').fill('越界读取场景');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await pullInbox(request, instance.local);
  await pending(page, 1).click({ timeout: 10000 });
  await drawer(page).getByRole('button', { name: /是否允许 read 访问/ }).click();
  let decisions = 0;
  // 真实决定落库后丢失回包，连带阻断自动补读，直到用户主动核对。
  await page.route('**/api/inbox**', route => route.request().method() === 'GET' ? route.abort('connectionreset') : route.continue());
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/inbox/*/decision', requestStage: 'Response' }] });
  let status: number | undefined;
  cdp.on('Fetch.requestPaused', event => {
    decisions++; status = event.responseStatusCode;
    void cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'ConnectionReset' });
  });
  await drawer(page).getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(drawer(page).getByText('没有收到处理结果，请先核对，避免重复提交。')).toBeVisible();
  await page.screenshot({ path: '.local/reports/mobile-app-redesign/i-uncertain.png' });
  await expect(drawer(page).getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0);
  await page.unroute('**/api/inbox**');
  const reading = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/inbox/') && response.request().method() === 'GET');
  await drawer(page).getByRole('button', { name: '核对结果' }).click();
  expect((await reading).ok()).toBe(true);
  expect(status).toBe(200);
  expect(decisions).toBe(1);
});

test('管理页与手机列表提供同一拉取入口，数字一致，手机不显示循环', async ({ page, request, instance }, info) => {
  const question = '采用哪份资料？';
  const { task } = await (await request.post(`${instance.local}/api/tasks`, {
    data: { commandId: crypto.randomUUID(), title: '来源核对', goal: '核对资料' },
  })).json();
  const asked = await request.post(`${instance.local}/api/tasks/${task.taskId}/requests`, {
    data: { commandId: crypto.randomUUID(), question },
  });
  expect(asked.ok()).toBeTruthy();
  await page.goto(instance.local);
  await openPanel(page, 'management');
  const navigation = page.getByRole('complementary', { name: '管理导航' });
  await navigation.getByRole('button', { name: /^Inbox/ }).click();
  const management = page.getByRole('main', { name: 'Inbox', exact: true });
  await expect(management.getByRole('button', { name: '拉取新内容', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('management.png'), animations: 'disabled' });

  // 手机通过真实配对访问同一服务，拉取后电脑端也应得到新计数。
  const phone = await page.context().newPage();
  await instance.connect(phone);
  await pending(phone, 0).click();
  await expect(phone.locator('.focus-cycle-button')).toHaveCount(0);
  const pull = drawer(phone).getByRole('button', { name: '拉取新内容', exact: true });
  await expect(pull).toBeEnabled();
  await phone.screenshot({ path: info.outputPath('phone-enabled.png'), animations: 'disabled' });
  await pull.click();
  const item = drawer(phone).getByRole('button').filter({ hasText: question });
  await expect(item).toHaveCount(1);
  await expect(pending(phone, 1)).toBeVisible();
  await expect(pull).toBeDisabled();
  await phone.screenshot({ path: info.outputPath('phone-list.png'), animations: 'disabled' });

  // 电脑随手机的拉取更新，三处数字一致。
  await expect(page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true })).toBeVisible();
  await expect(navigation.getByRole('button', { name: 'Inbox 1', exact: true })).toBeVisible();
  await expect(management.locator('.inbox-item')).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('management-list.png'), animations: 'disabled' });
  await item.click();
  await expect(pull).toHaveCount(0);
  await phone.close();
});
