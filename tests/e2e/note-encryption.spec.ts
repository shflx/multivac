import sharp from 'sharp';
import { test, expect, type Page } from '@playwright/test';
import { openPanel, fakeApiRoot } from './test-state.js';
import { replaceNoteBody, noteBody } from './notes-helpers.js';

async function openNotes(page: Page) {
  await page.goto('/'); await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management'); await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '笔记', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '笔记库' })).toBeVisible();
}
async function unlock(page: Page, password: string) {
  await page.getByLabel('笔记密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: /^解锁(?:笔记|并恢复转换)$/ }).click();
}
const editor = (page: Page) => page.locator('.notes-open-document:visible');
/** 已解锁的加密笔记：工具栏锁按钮直接锁定；取消加密在底栏加密状态旁。 */
async function lockNow(page: Page) {
  await editor(page).getByRole('button', { name: '锁定笔记', exact: true }).click();
}
async function decrypt(page: Page) {
  await editor(page).getByRole('button', { name: '取消加密', exact: true }).click();
  await page.getByRole('dialog', { name: '取消加密', exact: true }).getByRole('button', { name: '取消加密', exact: true }).click();
}

test('逐篇加密、跨窗口隔离、密文草稿恢复、讨论、换密码与取消加密', async ({ page, context, request }, testInfo) => {
  test.slow();
  const errors: string[] = [], contextRequests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/\/api\/sessions\/[^/]+\/context$/u.test(new URL(request.url()).pathname)) contextRequests.push(request.url());
  });
  const id = crypto.randomUUID(), ordinary = crypto.randomUUID(), title = `秘密标题-${id}`, body = `秘密正文-${id}`, password = `共用密码-${id}`;
  for (const input of [{ id, title, body }, { id: ordinary, title: `普通笔记-${ordinary}`, body: '普通正文' }]) {
    expect((await request.post(`${fakeApiRoot}/api/notes`, { data: { ...input, commandId: input.id } })).ok()).toBeTruthy();
  }
  const imageResponse = await request.post(`${fakeApiRoot}/api/notes/${id}/images`, { headers: { 'content-type': 'application/octet-stream' }, data: await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer() });
  expect(imageResponse.ok()).toBeTruthy(); const image = await imageResponse.json();
  await request.put(`${fakeApiRoot}/api/notes/${id}`, { data: { commandId: crypto.randomUUID(), expectedRevision: 1, title, body: `${body}\n\n![加密图片](note-image:${image.id})` } });
  await openNotes(page); await page.getByRole('button', { name: title, exact: false }).click();
  const peer = await context.newPage(); await openNotes(peer); await peer.getByRole('button', { name: title, exact: false }).click();
  await page.bringToFront();
  await editor(page).getByRole('button', { name: '加密此笔记', exact: true }).click();
  await page.getByRole('dialog', { name: '尚未设置笔记密码', exact: true }).getByRole('button', { name: '前往设置', exact: true }).click();
  const preferences = page.getByRole('main', { name: '偏好' });
  await preferences.getByRole('button', { name: '设置密码', exact: true }).click();
  const setup = page.getByRole('dialog', { name: '设置笔记密码', exact: true });
  await setup.getByLabel('密码', { exact: true }).fill(password); await setup.getByLabel('再次输入', { exact: true }).fill(password);
  await setup.getByRole('button', { name: '设置密码', exact: true }).click();
  await expect(preferences.getByRole('status').filter({ hasText: '笔记密码已设置' })).toBeVisible();
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '笔记', exact: true }).click();
  await editor(page).getByRole('button', { name: '加密此笔记', exact: true }).click();
  // 加密只用公钥：确认卡不再要求输入密码。
  const dialog = page.getByRole('dialog', { name: '加密此笔记', exact: true }); await expect(dialog.getByLabel('笔记密码')).toHaveCount(0);
  await editor(peer).getByLabel('笔记标题', { exact: true }).fill(title + '未保存');
  await dialog.getByRole('button', { name: '加密', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '未保存草稿' })).toBeVisible();
  expect((await request.get(`${fakeApiRoot}/api/notes/${id}`)).status()).toBe(200);
  await editor(peer).getByLabel('笔记标题', { exact: true }).fill(title);
  // 模拟完成通知抢在浏览器同步密文之前到达。只延迟这个窗口第一次读取新草稿包。
  await peer.evaluate(noteId => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      const value = get.call(this, key);
      if (this !== localStorage || !key.startsWith(`multivac:note-vault:${noteId}:`) || !value) return value;
      Storage.prototype.getItem = get;
      setTimeout(() => {
        window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage, newValue: value }));
      }, 50);
      return null;
    };
  }, id);
  await dialog.getByRole('button', { name: '加密', exact: true }).click();
  await expect(editor(page).getByRole('button', { name: '锁定笔记', exact: true })).toBeVisible();
  await expect(peer.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible();
  expect(await peer.evaluate(noteId => sessionStorage.getItem(`multivac:note-vault-pointer:${noteId}`), id)).toBeTruthy();
  expect((await request.get(`${fakeApiRoot}/api/notes/${id}`)).status()).toBe(423);
  await expect(editor(page).getByLabel('笔记标题', { exact: true })).toHaveValue(title);
  await expect.poll(() => editor(page).locator('.note-image img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(16);
  expect((await request.get(`${fakeApiRoot}/api/notes/${id}/images/${image.id}/content`)).status()).toBe(423);
  // 分块显示和块事务复用同一加密草稿通道，折叠偏好不存正文。
  await editor(page).getByRole('button', { name: '分块模式', exact: true }).click();
  await editor(page).getByRole('button', { name: '折叠块 1', exact: true }).click();
  await expect(editor(page).locator('.note-block-folded')).toHaveCount(1);
  await editor(page).getByRole('button', { name: '展开块 1', exact: true }).click();
  await editor(page).locator('.note-block-chrome').first().locator('summary').click();
  await editor(page).getByRole('button', { name: '创建副本', exact: true }).click();
  await expect(editor(page).locator('.note-block-chrome')).toHaveCount(2);
  await expect(editor(page).getByText('加密草稿已保存', { exact: true })).toBeVisible();
  expect(await page.evaluate(body => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }).includes(body), body)).toBe(false);
  await editor(page).getByRole('button', { name: '撤销正文修改', exact: true }).click();
  await expect(editor(page).getByRole('button', { name: '已保存', exact: true })).toBeVisible();
  await editor(page).getByRole('button', { name: '分块模式', exact: true }).click();
  await replaceNoteBody(page, `未保存密文草稿-${id}`);
  await expect.poll(() => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('multivac:note-vault:')).length)).toBeGreaterThan(0);
  // 等待草稿包已完成最新一轮写入；浏览器持久区不应出现标题、正文或未保存输入。
  await expect.poll(() => page.evaluate(({ title, body, draft }) => !JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }).includes(title) && !JSON.stringify(localStorage).includes(body) && !JSON.stringify(localStorage).includes(draft), { title, body, draft: `未保存密文草稿-${id}` })).toBeTruthy();
  await expect(editor(page).getByText('加密草稿已保存', { exact: true })).toBeVisible();
  const focusChecked = page.waitForResponse(response => response.url().includes(`/api/notes/${id}/access`));
  await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await focusChecked;
  await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);

  await openNotes(page);
  await expect(page.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible();
  await unlock(page, '错误密码'); await expect(page.getByRole('alert').filter({ hasText: /密码|解密/ })).toBeVisible();
  await unlock(page, password); await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);
  await editor(page).getByRole('button', { name: '保存笔记', exact: true }).click(); await expect(editor(page).getByRole('button', { name: '已保存', exact: true })).toBeVisible();
  await editor(page).getByRole('button', { name: '梳理助手', exact: true }).click();
  const question = editor(page).getByLabel('向梳理助手提问', { exact: true }); await expect(question).toBeEnabled(); await question.fill('讨论加密笔记'); await question.press('Enter');
  await expect(editor(page).locator('.note-message.assistant')).toHaveCount(1);
  await page.route('**/api/sessions/*/page-state', async route => { if (route.request().method() === 'PUT') await route.abort('failed'); else await route.continue(); });
  await question.fill('尚未发送的加密讨论草稿');
  await expect(editor(page).getByText('加密草稿已保存', { exact: true })).toBeVisible();
  await openNotes(page); await unlock(page, password);
  await expect(editor(page).getByLabel('向梳理助手提问', { exact: true })).toHaveValue('尚未发送的加密讨论草稿');
  await page.unroute('**/api/sessions/*/page-state');

  await lockNow(page); await expect(page.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible();
  await expect(page.getByText(`未保存密文草稿-${id}`, { exact: true })).toHaveCount(0);
  await unlock(page, password); await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/restart`)).status()).toBe(202);
  await expect(page.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible({ timeout: 15000 });
  await unlock(page, password); await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);
  await page.getByRole('button', { name: `普通笔记-${ordinary}`, exact: false }).click();
  await editor(page).getByRole('button', { name: '加密此笔记', exact: true }).click();
  const secondDialog = page.getByRole('dialog', { name: '加密此笔记', exact: true }); await secondDialog.getByRole('button', { name: '加密', exact: true }).click();
  await expect(editor(page).getByRole('button', { name: '锁定笔记', exact: true })).toBeVisible();
  expect((await request.get(`${fakeApiRoot}/api/notes/${ordinary}`)).status()).toBe(423);
  await lockNow(page);
  await expect(page.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible();
  // 当前窗口已解锁的加密笔记在侧栏显示真实标题；刚锁定的笔记仍显示“加密笔记”。
  await expect(page.locator('.note-list-open').filter({ hasText: '加密笔记' })).toHaveCount(1);
  await page.locator('.note-list-open:not([aria-current="true"])').filter({ hasText: title }).click();
  await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '偏好', exact: true }).click();
  await page.getByRole('main', { name: '偏好' }).getByRole('button', { name: '修改密码', exact: true }).click();
  const change = page.getByRole('dialog', { name: '修改笔记密码', exact: true });
  await change.getByLabel('原密码', { exact: true }).fill(password); await change.getByLabel('新密码', { exact: true }).fill(password + '新');
  await change.getByLabel('再次输入', { exact: true }).fill(password + '新'); await change.getByRole('button', { name: '修改密码', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '笔记密码已修改' })).toBeVisible();
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '解锁笔记', exact: true })).toBeVisible();
  await unlock(page, password); await expect(page.getByRole('alert').filter({ hasText: /密码|解密/ })).toBeVisible();
  await unlock(page, password + '新'); await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`);
  await decrypt(page);
  await expect(editor(page).getByRole('button', { name: '加密此笔记', exact: true })).toBeVisible();
  expect((await (await request.get(`${fakeApiRoot}/api/notes/${id}`)).json()).body).toBe(`未保存密文草稿-${id}`);
  await page.locator('.note-list-open:not([aria-current="true"])').filter({ hasText: '加密笔记' }).click();
  await unlock(page, password + '新'); await expect(noteBody(page)).toHaveText('普通正文');
  await decrypt(page);
  await expect(editor(page).getByRole('button', { name: '加密此笔记', exact: true })).toBeVisible();
  expect((await (await request.get(`${fakeApiRoot}/api/notes/${ordinary}`)).json()).body).toBe('普通正文');
  await page.getByRole('button', { name: title, exact: false }).click();
  let conversions = 0;
  await page.route(`**/api/notes/${id}/protection`, async route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'encrypt') { conversions++; await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await editor(page).getByRole('button', { name: '加密此笔记', exact: true }).click();
  // 曾加密又取消的笔记沿用原逐篇密钥，再次加密需要密码。
  const again = page.getByRole('dialog', { name: '加密此笔记', exact: true });
  await again.getByLabel('笔记密码').fill(password + '新'); await again.getByRole('button', { name: '加密', exact: true }).click();
  await expect(page.getByRole('button', { name: '解锁并恢复转换', exact: true })).toBeVisible();
  await page.unroute(`**/api/notes/${id}/protection`); await unlock(page, password + '新');
  await expect(noteBody(page)).toHaveText(`未保存密文草稿-${id}`); expect(conversions).toBe(1);
  await expect.poll(() => page.evaluate(title => !JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }).includes(title), title)).toBeTruthy();
  await page.screenshot({ path: testInfo.outputPath('note-encryption-complete.png') });
  await page.goto('/?note-back-check=1'); await page.goBack();
  await openPanel(page, 'management'); await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: /^解锁(?:笔记|并恢复转换)$/ })).toBeVisible();
  await expect(page.getByText(`未保存密文草稿-${id}`, { exact: true })).toHaveCount(0);
  await peer.close();
  expect(contextRequests).toEqual([]);
  expect(errors).toEqual([]);
});
