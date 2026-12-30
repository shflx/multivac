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
import { launchService, serviceEnvironment } from '../service.mjs';
import { pairHttp } from '../../web/tests/device-client.mjs';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const packaged = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const takeover = process.argv.includes('--takeover');
const codex = process.argv.includes('--codex');
const native = process.argv.includes('--native');
if (native && !packaged) throw new Error('--native 需要指定已安装的桌面程序。');
const base = join(workspace, '.local/runs'); await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, '桌面 验证-'));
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
// 只继承图形会话和标准系统目录。测试远程入口时仍只监听回环地址。
const inherit = (keys) => Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
const windows = process.platform === 'win32';
const environment = { HOME: root, LANG: 'zh_CN.UTF-8', PI_OFFLINE: '1',
  ...(windows ? {
    ...inherit(['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ComSpec', 'PATHEXT', 'MULTIVAC_GIT_ROOT']),
    USERPROFILE: root, APPDATA: join(root, 'Roaming'), LOCALAPPDATA: join(root, 'Local'),
    TEMP: root, TMP: root, PATH: join(process.env.SystemRoot, 'System32'),
  } : { SHELL: '/bin/sh', PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    ...inherit(['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE']) }),
  MULTIVAC_DATA_DIR: data, MULTIVAC_WORK_ROOT: join(root, '中文 工作目录'), MULTIVAC_TRASH_DIR: join(root, 'trash'),
  MULTIVAC_REMOTE_HOST: '127.0.0.1',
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

// AppArmor 等系统策略会区分启动入口。由桌面主进程启动随包 Node，复用服务的环境构造和验收用例。
async function verifyPackagedService(desktop) {
  const resources = await desktop.evaluate(({ app }) => app.isPackaged && process.resourcesPath);
  assert.ok(resources, '需要已打包的桌面应用。');
  const node = join(resources, 'runtime', 'bin', windows ? 'node.exe' : 'node');
  const entry = join(workspace, 'apps/server/tests/native/installed.mjs');
  const options = { cwd: root, env: serviceEnvironment(environment, root, node, false), windowsHide: true, timeout: 180_000 };
  const result = await desktop.evaluate((_, { node, entry, options }) => new Promise(resolve => {
    const { execFile } = process.getBuiltinModule('node:child_process');
    execFile(node, ['--test', entry], options, (error, stdout, stderr) => {
      resolve({ error: error?.message, stdout, stderr });
    });
  }), { node, entry, options });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  assert.equal(result.error, undefined, result.error);
  console.log('桌面主进程启动随包服务验收：通过。');
}

let electron;
let child;
let stream;
let finished = false;
try {
  if (takeover) await prepareTakeover();
  electron = await _electron.launch({
    chromiumSandbox: true,
    ...(packaged ? { executablePath: resolve(packaged) } : {}),
    args: [...(packaged ? [] : [fileURLToPath(new URL('../', import.meta.url))]),
      `--user-data-dir=${join(root, 'chromium')}`, '--enable-remote-access'],
    // 不继承开发机的 Node、服务、Pi 配置或用户路径。源码版仅显式传入测试 Node。
    env: { ...environment, ...(packaged ? {} : { MULTIVAC_DESKTOP_NODE: process.execPath }) },
  });
  child = electron.process();
  let page = await electron.firstWindow({ timeout: 25_000 });
  page.setDefaultTimeout(12_000);
  await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  // 页面可被调试器访问时，原生窗口仍可能是隐藏的。
  await expect.poll(() => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible()),
    { timeout: 25_000, message: '首次启动应显示桌面窗口' }).toBe(true);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  assert.equal(await page.evaluate(() => typeof window.onHistoryScrollPhase), 'function');
  const { platform, capabilities } = await (await fetch(`${origin}/api/host/capabilities`)).json();
  const missing = capabilities.filter(item => !item.available);
  console.log('本机能力', platform, capabilities.map(item => item.id + '=' + item.available).join(' '));
  assert.ok(!missing.some(item => ['storage', 'terminal', 'workspace'].includes(item.id)), JSON.stringify(missing));
  if (process.argv.includes('--strict')) assert.deepEqual(missing, []);
  if (native) await verifyPackagedService(electron);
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

  console.log('图片与远程权限验证完成。');
  // 窗口创建和 HTTP 可用时，渲染器可能还在核对入口。等到草稿可编辑再操作工作台。
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await expect(draft).toBeVisible({ timeout: 25_000 });
  await expect(draft).toBeEditable();
  await page.keyboard.press('ControlOrMeta+G');
  await expect(page.getByRole('dialog', { name: '面板跳转' })).toBeVisible();
  await page.keyboard.press('2');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  // 面板切换期间两者都可能不可见，过早切换反而会把已展开的侧栏收起。
  await expect(rail.or(page.locator('.workspace-rail-edge'))).toBeVisible({ timeout: 12_000 });
  if (!await rail.isVisible()) await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeVisible();
  const create = page.getByRole('button', { name: '在「默认工作区」新建会话或终端' });
  await create.click();
  await page.getByRole('menuitem', { name: /^空白终端/ }).click();
  const dialog = page.getByRole('dialog', { name: '新建终端' });
  await expect(dialog.getByLabel('终端名称')).toBeFocused();
  await dialog.getByLabel('终端名称').fill('桌面终端');
  await dialog.getByRole('button', { name: '启动', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const terminal = page.locator('.terminal-view');
  await expect(terminal).toHaveAttribute('data-connection', 'connected');
  await terminal.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText("printf 'desktop-%s\\n' 'pty-ok'");
  await page.keyboard.press('Enter');
  await expect.poll(() => terminal.locator('.xterm-rows').textContent()).toContain('desktop-pty-ok');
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
  console.log('终端输入与显示验证完成。');
  const instances = await terminalInstances();
  assert.equal(instances.length, 1);

  if (process.platform === 'darwin') {
    await Promise.all([page.waitForEvent('close', { timeout: 5000 }),
      electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())]);
    assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
    const next = electron.waitForEvent('window');
    await electron.evaluate(({ app }) => app.emit('activate'));
    page = await next;
    page.setDefaultTimeout(12_000);
    await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  } else {
    // 取消关窗应保留同一窗口；随后仍可正常使用原终端和事件流。
    const cancelled = await electron.evaluate(async ({ BrowserWindow, dialog }) => {
      const view = BrowserWindow.getAllWindows()[0];
      const show = dialog.showMessageBox;
      try {
        const result = new Promise(resolve => {
          dialog.showMessageBox = async options => { resolve(options.title); return { response: 0 }; };
        });
        view.close();
        return await result;
      } finally { dialog.showMessageBox = show; }
    });
    assert.equal(cancelled, '退出 Multivac');
    assert.equal(page.isClosed(), false);
  }
  assert.equal((await http('/api/assistant/session', { headers })).statusCode, 200);
  assert.equal(stream.destroyed, false);
  assert.deepEqual(await terminalInstances(), instances);

  console.log('关窗策略与终端连接验证完成。');
  const disconnected = new Promise((resolve, reject) => {
    stream.once('close', resolve);
    stream.once('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
  });
  const closed = once(electron, 'close');
  // 自动化只替代原生确认按钮，实际 before-quit / 服务停止逻辑照常执行。
  await electron.evaluate(({ app, dialog, BrowserWindow }) => {
    dialog.showMessageBox = async options => {
      if (options.title !== '退出 Multivac') throw new Error(`Unexpected dialog: ${options.title}`);
      return { response: 1 };
    };
    setTimeout(() => process.platform === 'darwin' ? app.quit() : BrowserWindow.getAllWindows()[0].close(), 100);
  });
  await Promise.race([Promise.all([closed, disconnected]), new Promise((_, reject) => {
    setTimeout(() => reject(new Error('App 或远程事件流没有正常关闭')), 25_000).unref();
  })]);
  assert.equal(child.exitCode, 0);
  await assert.rejects(http('/'), { code: 'ECONNREFUSED' });
  finished = true;
  console.log('Electron 渲染、SQLite、图片上传读取、终端实例保留、远程登录及路由限制、关窗策略与 SSE 保持、App 退出后断开：通过。');
} catch (error) {
  console.error(error);
  throw error;
} finally {
  stream?.destroy();
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit');
    // 失败样本也通过明确退出交给应用收尾，不在无人值守时一直等待原生对话框。
    await electron.evaluate(({ app, dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
      setTimeout(() => app.quit(), 10);
    }).catch(() => {});
    await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 25_000).unref())]);
  }
  // 保留失败样本，避免在 IPC 断开后仍在清理的服务上删除持久文件。
  if (finished) await rm(root, { recursive: true, force: true });
  else console.error(`验证失败，临时数据保留于 ${root}`);
}
