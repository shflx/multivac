import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import type { McpManagementDetail } from '@multivac/contracts';
import { openPanel } from './test-state.js';
import { chooseOption } from './select-helpers.js';

test.use({ trace: 'off' });

test('从 JSON 文件导入 stdio，从粘贴导入 HTTP，并在连接前单独确认账号', async ({ page, request }) => {
  const env = 'synthetic-browser-stdio-2d01';
  const bearer = 'synthetic-browser-bearer-31fc';
  const discarded = 'synthetic-browser-discarded-987b';
  const consoleLines: string[] = [];
  page.on('console', message => consoleLines.push(message.text()));
  let authenticatedLists = 0;
  const remote = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${bearer}` || req.url !== '/api/mcp') { res.writeHead(401).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    if (message.method === 'tools/list') authenticatedLists++;
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
      : { tools: [{ name: 'verified_http_auth', inputSchema: { type: 'object' } }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((done, reject) => remote.once('error', reject).listen(0, 'localhost', done));
  const directory = resolve('.tmp');
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, 'mcp-import-e2e-'));
  try {
    const script = join(root, 'server.cjs');
    await writeFile(script, `
if (process.env.CHECK_VALUE !== ${JSON.stringify(env)} || process.argv[2] !== 'argument with spaces') process.exit(2);
process.stderr.write(process.env.CHECK_VALUE);
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize' ? {protocolVersion:'2025-06-18',capabilities:{tools:{}}}
    : {tools:[{name:'verified_stdio_env',inputSchema:{type:'object'}}]};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result}) + '\\n');
});
`);
    const suffix = randomUUID().slice(0, 8);
    const stdioName = `stdio-${suffix}`;
    const httpName = `nowx-${suffix}`;
    const url = `http://localhost:${(remote.address() as { port: number }).port}/api/mcp`;
    const httpConfig = (token: string) => JSON.stringify({ mcpServers: { [httpName]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } });
    await page.goto('/');
    await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '能力', exact: true }).click();
    const mcp = page.getByRole('region', { name: 'MCP 服务与工具管理' });
    const start = () => page.getByRole('button', { name: '添加或导入 MCP', exact: true }).first().click();
    const preview = async (name: string, privateValue: string) => {
      const posted = page.waitForRequest(req => req.url().endsWith('/api/mcp/preview'));
      const replied = page.waitForResponse(res => res.url().endsWith('/api/mcp/preview'));
      await mcp.getByRole('button', { name: '解析并预览' }).click();
      expect((await posted).postData()).not.toContain(privateValue);
      const response = await replied;
      expect(response.ok()).toBeTruthy();
      expect(await response.text()).not.toContain(privateValue);
      const result = mcp.getByRole('region', { name: `导入预览 ${name}` });
      await expect(result).toBeVisible();
      await expect(mcp).not.toContainText(privateValue);
      return result;
    };
    async function connect(name: string, tool: string) {
      const detail = mcp.getByRole('region', { name: `MCP 服务 ${name}` });
      await detail.getByRole('button', { name: '启用服务' }).click();
      await detail.getByRole('button', { name: /^导入账号/ }).click();
      await detail.getByRole('button', { name: '预览连接范围' }).click();
      await page.getByRole('dialog', { name: '确认连接 MCP 服务' }).getByRole('button', { name: '按此范围连接' }).click();
      // 工具在单独的页签里；核对后回到概览管理连接。
      await detail.getByRole('tab', { name: /^工具/ }).click();
      await expect(detail.getByText(tool, { exact: true })).toBeVisible();
      await detail.getByRole('tab', { name: '概览' }).click();
      await detail.getByRole('button', { name: '关闭连接', exact: true }).click();
      await expect(detail.getByText(/本地已关闭/)).toBeVisible();
      return detail;
    }
    async function serviceDetail(name: string): Promise<McpManagementDetail> {
      const list = await (await request.get('/api/mcp')).json();
      const service = list.services.find((item: { name: string }) => item.name === name);
      expect(service).toBeDefined();
      const result = await request.get(`/api/mcp/detail?serviceId=${service.serviceId}`);
      expect(result.ok()).toBeTruthy();
      const raw = await result.text();
      for (const secret of [env, bearer, discarded]) expect(raw).not.toContain(secret);
      return JSON.parse(raw);
    }

    const emptyHeaders = JSON.stringify({ mcpServers: { publicDemo: { type: 'http', url, headers: {} } } });
    for (const source of ['paste', 'file']) {
      await start();
      if (source === 'paste') await mcp.getByLabel('MCP 配置 JSON').fill(emptyHeaders);
      else await mcp.getByLabel('选择 JSON 文件').setInputFiles({ name: 'empty-headers.json', mimeType: 'application/json', buffer: Buffer.from(emptyHeaders) });
      const publicPreview = await preview('publicDemo', bearer);
      await expect(publicPreview).toContainText(url);
      await mcp.getByRole('button', { name: '结束导入' }).click();
      await page.getByRole('dialog', { name: '放弃未保存的能力草稿' }).getByRole('button', { name: '放弃草稿' }).click();
      await expect(publicPreview).toHaveCount(0);
    }

    await start();
    await mcp.getByLabel('选择 JSON 文件').setInputFiles({ name: 'mcp.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
      mcpServers: { [stdioName]: { command: process.execPath, args: [script, 'argument with spaces'], env: { CHECK_VALUE: env, PLACEHOLDER: '' } } },
    })) });
    const stdioPreview = await preview(stdioName, env);
    await expect(stdioPreview).toContainText('CHECK_VALUE');
    await stdioPreview.getByRole('button', { name: '确认登记此服务' }).click();
    await expect(stdioPreview.getByLabel('目标账号')).toBeVisible();
    expect((await serviceDetail(stdioName)).accounts).toHaveLength(0);
    await stdioPreview.getByRole('button', { name: '确认保存私有凭据' }).click();
    await connect(stdioName, 'verified_stdio_env');

    await start();
    await mcp.getByLabel('MCP 配置 JSON').fill(httpConfig(bearer));
    const httpPreview = await preview(httpName, bearer);
    await httpPreview.getByRole('button', { name: '确认登记此服务' }).click();
    await expect(httpPreview).toContainText(url);
    let writes = 0;
    await page.route('**/api/mcp/account-configure', async route => {
      writes++;
      const response = await route.fetch({ maxRetries: 0 });
      expect(response.ok()).toBeTruthy();
      expect(await response.text()).not.toContain(bearer);
      await route.abort();
    });
    const lookup = page.waitForResponse(res => res.url().endsWith('/api/mcp/account-configure-result'));
    await httpPreview.getByRole('button', { name: '确认保存私有凭据' }).click();
    expect((await lookup).ok()).toBeTruthy();
    expect(writes).toBe(1);
    const detail = await connect(httpName, 'verified_http_auth');
    expect(authenticatedLists).toBe(1);
    const before = await serviceDetail(httpName);

    await detail.getByRole('button', { name: '编辑配置' }).click();
    await mcp.getByLabel('MCP 配置 JSON').fill(httpConfig(discarded));
    const edit = await preview(httpName, discarded);
    await edit.getByRole('button', { name: '确认登记此服务' }).click();
    await chooseOption(edit, '目标账号', new RegExp(`^${before.accounts[0]!.label}`));
    await edit.getByRole('button', { name: '取消账号配置' }).click();
    await expect(detail.getByRole('button', { name: '启用服务' })).toBeVisible();
    const after = await serviceDetail(httpName);
    expect(after.accounts).toEqual(before.accounts);
    expect(after.service.serviceId).toBe(before.service.serviceId);
    expect(after.service.enabled).toBe(false);
    expect(writes).toBe(1);
    for (const value of [env, bearer, discarded]) expect(consoleLines.join('\n')).not.toContain(value);
  } finally {
    await rm(root, { recursive: true, force: true });
    await new Promise<void>(done => remote.close(() => done()));
  }
});
