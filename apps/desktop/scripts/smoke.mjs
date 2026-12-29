import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { expect } from '@playwright/test';
import sharp from 'sharp';
import { launchService } from '../service.mjs';
import { pairHttp } from '../../web/tests/device-client.mjs';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const base = join(workspace, '.local', 'tmp'); await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'desktop-smoke-'));
const packaged = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const takeover = process.argv.includes('--takeover');
const codex = process.argv.includes('--codex');
const reservation = createServer().listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise(resolve => reservation.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const remote = { host: `100.64.0.8:${port}`, origin: `http://100.64.0.8:${port}` };
const token = 'desktop-fixture-token-for-this-test-only';
function http(path, { method = 'GET', headers = {}, body, stream = false } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL(path, origin), { method, headers }, incoming => {
      if (stream) { resolve(incoming); return; }
      incoming.resume(); incoming.once('end', () => resolve(incoming));
    });
    outgoing.setTimeout(10_000, () => outgoing.destroy(new Error('HTTP timeout')));
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

const data = join(root, 'data');
const environment = { HOME: root, SHELL: '/bin/sh', PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  MULTIVAC_DATA_DIR: data, MULTIVAC_WORK_ROOT: join(root, 'work'), MULTIVAC_TRASH_DIR: join(root, 'trash'),
  PI_CODING_AGENT_DIR: join(root, 'pi'), MULTIVAC_PORT: String(port), MULTIVAC_REMOTE_TOKEN: token, MULTIVAC_FAKE_ASSISTANT: '1' };
const session = { sessionId: 'desktop-smoke-session', title: '多窗口验证样本' };
const preferences = '/api/preferences';
function send(path, method, data) {
  return fetch(`${origin}${path}`, { method, headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
}
async function prepareTakeover() {
  const original = join(root, 'cli-data');
  const service = launchService({ node: process.execPath, entry: join(workspace, 'apps/server/dist/main.js'), home: root,
    environment: { ...environment, MULTIVAC_DATA_DIR: original } });
  try {
    await service.ready;
    assert.equal((await send('/api/sessions', 'POST', session)).status, 201);
    assert.equal((await send(preferences, 'PATCH', { recentDays: 14 })).status, 200);
  } finally { assert.deepEqual(await service.stop(), { code: 0, signal: null }); }
  // 只复制本脚本刚刚写入并停止的 CLI 样本，不接受外部生产目录。
  await cp(original, data, { recursive: true });
}

let electron;
let child;
let stream;
let finished = false;
try {
  if (takeover) await prepareTakeover();
  electron = await _electron.launch({
    ...(packaged ? { executablePath: resolve(packaged) } : {}),
    args: [...(packaged ? [] : [fileURLToPath(new URL('../', import.meta.url))]),
      `--user-data-dir=${join(root, 'chromium')}`, '--enable-remote-access'],
    // 不继承开发机的 Node、服务、Pi 配置或用户路径。源码版仅显式传入测试 Node。
    env: { ...environment, ...(packaged ? {} : { MULTIVAC_DESKTOP_NODE: process.execPath }) },
  });
  child = electron.process();
  let page = await electron.firstWindow({ timeout: 25_000 });
  await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  if (takeover) {
    const sessions = await (await fetch(`${origin}/api/sessions`)).json();
    assert.ok(sessions.sessions.some(record => record.sessionId === session.sessionId && record.title === session.title));
    assert.equal((await (await fetch(`${origin}${preferences}`)).json()).preferences.recentDays, 14);
    console.log('CLI 生产模式合成副本：会话及非默认偏好读取通过。');
  } else {
    assert.equal((await send('/api/sessions', 'POST', session)).status, 201);
  }
  const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: 'red' } }).png().toBuffer();
  const imageRoute = `/api/sessions/${session.sessionId}/images`;
  const upload = await fetch(`${origin}${imageRoute}`, { method: 'POST', body: png, headers: { origin } });
  assert.equal(upload.status, 200);
  const image = await upload.json();
  assert.equal(image.width, 32);
  const restored = await fetch(`${origin}${imageRoute}/${image.id}/content`);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), png);
  const unauthenticated = await http('/api/assistant/session', { headers: remote });
  assert.equal(unauthenticated.statusCode, 401);
  const login = await http('/api/access/login', { method: 'POST', headers: { ...remote, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  assert.equal(login.statusCode, 404);
  assert.equal(login.headers['set-cookie'], undefined);
  const phone = await pairHttp(port);
  const ticket = await phone.session();
  assert.match(ticket.cookie, /HttpOnly; SameSite=Strict; Max-Age=43200/u);
  const cookie = ticket.cookie.split(';')[0];
  const headers = { ...remote, cookie };
  assert.equal((await http('/api/terminals/list', { method: 'POST', headers })).statusCode, 403);
  stream = await http('/api/events', { headers, stream: true });
  assert.equal(stream.statusCode, 200);
  stream.setTimeout(0); stream.resume();

  await expect(page.getByRole('textbox', { name: 'Multivac 草稿' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+G');
  await expect(page.getByRole('dialog', { name: '面板跳转' })).toBeVisible();
  await page.keyboard.press('2');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  // 面板切换未完成时不能按快捷键，否则会把刚展开的侧栏收起。
  await expect(rail.or(page.locator('.workspace-rail-edge'))).toBeVisible();
  if (!await rail.isVisible()) await page.keyboard.press('ControlOrMeta+B');
  const create = page.getByRole('button', { name: '在「默认工作区」新建会话或终端' });
  await create.click();
  await page.getByRole('menuitem', { name: /^空白终端/ }).click();
  const dialog = page.getByRole('dialog', { name: '新建终端' });
  await expect(dialog.getByLabel('终端名称')).toBeFocused();
  await dialog.getByLabel('终端名称').fill('终端');
  await dialog.getByRole('button', { name: '启动', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const terminal = page.locator('.terminal-view');
  await expect(terminal).toHaveAttribute('data-connection', 'connected');
  if (codex) {
    await terminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText('codex --version');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await terminal.locator('.xterm-rows').textContent()) ?? '').toMatch(/codex-cli\s+\d+\./u);
    console.log('工作区终端已启动本机安装的 Codex CLI（仅 --version）。');
  }
  async function terminalInstances() {
    const res = await page.request.post(`${origin}/api/terminals/list`, { headers: { origin }, data: { workspaceId: 'default' } });
    assert.equal(res.status(), 200);
    return (await res.json()).terminals.map(record => [record.terminalId, record.instanceId]);
  }
  const instances = await terminalInstances();
  assert.equal(instances.length, 1);

  await Promise.all([page.waitForEvent('close', { timeout: 5000 }),
    electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())]);
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
  assert.equal((await http('/api/assistant/session', { headers })).statusCode, 200);
  assert.equal(stream.destroyed, false);
  const next = electron.waitForEvent('window');
  await electron.evaluate(({ app }) => app.emit('activate'));
  page = await next;
  await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  assert.deepEqual(await terminalInstances(), instances);

  const disconnected = new Promise((resolve, reject) => {
    stream.once('close', resolve);
    stream.once('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
  });
  const closed = once(electron, 'close');
  // 自动化只替代原生确认按钮，实际 before-quit / 服务停止逻辑照常执行。
  await electron.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async options => {
      if (options.title !== '退出 Multivac') throw new Error(`Unexpected dialog: ${options.title}`);
      return { response: 1 };
    };
    setTimeout(() => app.quit(), 100);
  });
  await Promise.race([Promise.all([closed, disconnected]), new Promise((_, reject) => {
    setTimeout(() => reject(new Error('App 或远程事件流没有正常关闭')), 25_000).unref();
  })]);
  assert.equal(child.exitCode, 0);
  await assert.rejects(http('/'), { code: 'ECONNREFUSED' });
  finished = true;
  console.log('Electron 渲染、SQLite、图片上传读取、终端实例保留、远程登录及路由限制、关窗保持 SSE、App 退出后断开：通过。');
} finally {
  stream?.destroy();
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit');
    child.kill('SIGTERM');
    await stopped;
  }
  // 保留失败样本，避免在 IPC 断开后仍在清理的服务上删除持久文件。
  if (finished) await rm(root, { recursive: true, force: true });
  else console.error(`验证失败，临时数据保留于 ${root}`);
}
