import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { GLOBAL_ASSISTANT_SESSION_ID, type McpManagementDetail, type McpManagementList } from '@multivac/contracts';
import { chooseOption, pickOption, selectTrigger } from './select-helpers.js';
import { openCapabilities } from './composer-helpers.js';
import { fakeApiRoot, openPanel, resetE2eState, restartE2eServer } from './test-state.js';

test('无认证 stdio 按需连接，Inbox 和管理页共享工具调用策略', async ({ page, request }) => {
  // 本地 stdio 服务会随主服务重启，并依次核对会话、智能体、项目和全局规则。
  test.setTimeout(150_000);
  await resetE2eState(request);
  const directory = resolve('.tmp');
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, 'mcp-policy-e2e-'));
  const serviceName = `本地测试 ${randomUUID().slice(0, 8)}`;
  const toolName = 'policy_lookup';
  const list = async () => (await (await request.get(`${fakeApiRoot}/api/mcp`)).json() as McpManagementList).services;
  const management = page.getByRole('complementary', { name: '管理导航' });
  const detail = page.getByRole('region', { name: `MCP 服务 ${serviceName}` });
  const open = (name: string) => management.getByRole('button', { name, exact: true }).click();
  let serviceId: string | undefined;
  let connectionPreviews = 0;
  page.on('request', req => { if (req.url().endsWith('/api/mcp/connect-preview')) connectionPreviews++; });

  try {
    const script = join(root, 'service.cjs');
    await writeFile(script, `
const tools = [${JSON.stringify(toolName)}, ...Array.from({ length: 24 }, (_, n) => 'other_tool_' + n)].map(name => ({
  name, annotations: { readOnlyHint: true }, inputSchema: { type: 'object' },
}));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
    : m.method === 'tools/list' ? { tools } : { content: [{ type: 'text', text: 'stdio-policy-ok' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`);
    await page.goto('/');
    await openPanel(page, 'management');
    await open('能力');
    await page.getByRole('button', { name: '添加 MCP', exact: true }).first().click();
    await page.getByLabel('MCP 配置 JSON').fill(JSON.stringify({ mcpServers: { [serviceName]: { command: process.execPath, args: [script] } } }));
    await page.getByRole('button', { name: '解析并预览' }).click();
    const preview = page.getByRole('region', { name: `导入预览 ${serviceName}` });
    await expect(preview).toContainText('默认允许所有工具，可在详情中调整');
    await expect(preview.getByRole('note')).toContainText('以你的身份在本机运行');
    await preview.getByRole('button', { name: '确认登记此服务' }).click();
    await detail.getByRole('tab', { name: /^工具/ }).click();
    const defaultPolicy = selectTrigger(detail, '默认策略');
    await expect(defaultPolicy).toHaveAccessibleName('默认策略：允许');
    serviceId = (await list()).find(item => item.name === serviceName)?.serviceId;
    expect(serviceId).toBeTruthy();
    const facts = async () => await (await request.get(`${fakeApiRoot}/api/mcp/detail?serviceId=${serviceId}`)).json() as McpManagementDetail;
    const sessionId = `policy-${randomUUID()}`;
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: 'MCP 新工作会话' } })).ok()).toBeTruthy();
    const send = async (id: string, name: string, invoke = true) => {
      const global = id === GLOBAL_ASSISTANT_SESSION_ID;
      const base = global ? '/api/assistant' : `/api/sessions/${id}`;
      const commandId = `policy-${name}-${randomUUID()}`;
      const text = `内部工具：list_mcp_tools` + (invoke ? `\n内部工具：call_mcp_tool#${commandId} ${JSON.stringify({ capabilityId: `$mcp:${toolName}`, arguments: {} })}` : '');
      const sent = request.post(`${fakeApiRoot}${base}/turns`, { data: { commandId, assistantSessionId: id, text, contextRefs: [] } });
      void sent.catch(() => {});
      return { commandId, wait: async () => {
        const response = await sent;
        expect(response.ok(), await response.text()).toBeTruthy();
        await expect.poll(async () => (await (await request.get(`${fakeApiRoot}${base}/commands/${commandId}`)).json()).status).toBe('terminal');
      } };
    };
    for (const id of [sessionId, GLOBAL_ASSISTANT_SESSION_ID]) {
      const turn = await send(id, 'allow');
      await turn.wait();
      const call = (await facts()).calls.find(item => item.identity.toolCallId === turn.commandId);
      expect(call).toMatchObject({ state: 'succeeded', authorizationId: null });
    }
    expect((await (await request.get(`${fakeApiRoot}/api/inbox`)).json()).pendingCount).toBe(0);
    expect(connectionPreviews).toBe(0);

    // 两条连接正常结束，随后新建一条连接，模拟服务在仍有活动句柄时意外退出。
    const connections = (await facts()).connections;
    expect(connections).toHaveLength(2);
    for (const { connection } of connections) {
      const stopped = await request.post(`${fakeApiRoot}/api/mcp/disconnect`, { data: { commandId: randomUUID(), connectionId: connection.connectionId } });
      expect((await stopped.json()).localStopConfirmedAt).toBeTruthy();
    }
    const active = await send(GLOBAL_ASSISTANT_SESSION_ID, 'before-restart');
    await active.wait();
    const before = await facts();
    const interrupted = before.connections.find(item => item.connection.state === 'connected')!.connection;
    expect(interrupted.sessionId).toBe(GLOBAL_ASSISTANT_SESSION_ID);
    await restartE2eServer(request);
    const recovered = await facts();
    expect(recovered.connections.find(item => item.connection.connectionId === interrupted.connectionId)).toMatchObject({
      usable: false, connection: { state: 'closed', localStopConfirmedAt: null, errorCode: 'result-unknown' },
    });
    expect(recovered.calls).toHaveLength(before.calls.length);
    expect(recovered.calls.find(item => item.identity.toolCallId === active.commandId)?.state).toBe('succeeded');
    const restarted = await send(GLOBAL_ASSISTANT_SESSION_ID, 'restarted');
    await restarted.wait();
    expect((await facts()).calls.find(item => item.identity.toolCallId === restarted.commandId)).toMatchObject({ state: 'succeeded', authorizationId: null });

    await chooseOption(detail, '默认策略', '询问');
    await expect(defaultPolicy).toHaveAccessibleName('默认策略：询问');
    await detail.getByRole('tab', { name: /^工具/ }).click();
    const policy = selectTrigger(detail, `${toolName} 调用策略`);
    const row = detail.locator('.mcp-tool').filter({ has: selectTrigger(page, `${toolName} 调用策略`) });
    await pickOption(policy, '禁止');
    await expect(row).toHaveClass(/has-policy-override/u);
    await expect(detail.locator('.mcp-tool.has-policy-override')).toHaveCount(1);
    const denied = await send(sessionId, 'deny');
    await denied.wait();
    expect((await facts()).calls.some(item => item.identity.toolCallId === denied.commandId)).toBe(false);
    await pickOption(policy, '沿用默认 · 询问');
    await expect(row).not.toHaveClass(/has-policy-override/u);

    const asking = await send(sessionId, 'ask');
    // 交互中的工具授权会立即进入 Inbox，无需手动拉取。
    await page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
    const inbox = page.getByRole('dialog', { name: 'Inbox', exact: true });
    await inbox.getByRole('button', { name: /policy_lookup/u }).click();
    await expect(inbox).toContainText('效果提示');
    await expect(inbox.getByRole('radio')).toHaveCount(4);
    await inbox.getByRole('radio', { name: /^总是允许此工具/u }).check();
    await inbox.getByRole('button', { name: '确认决定' }).click();
    await asking.wait();
    await inbox.getByRole('button', { name: '关闭 Inbox', exact: true }).click();
    await expect(policy).toHaveAccessibleName(`${toolName} 调用策略：允许`);
    await expect(row).toHaveClass(/has-policy-override/u);
    await expect(defaultPolicy).toHaveAccessibleName('默认策略：询问');
    const remembered = await send(sessionId, 'remembered');
    await remembered.wait();
    expect((await facts()).calls.find(item => item.identity.toolCallId === remembered.commandId)).toMatchObject({ state: 'succeeded', authorizationId: null });
    await pickOption(policy, '沿用默认 · 询问');
    await expect(row).not.toHaveClass(/has-policy-override/u);
    await expect(policy).toHaveAccessibleName(`${toolName} 调用策略：沿用默认 · 询问`);

    // 在实际窄栏的视口内验证容器可滚动，并检查工具名与下拉框的边界。
    await page.setViewportSize({ width: 850, height: 780 });
    const tools = detail.locator('.mcp-tools').first();
    await expect(tools).toBeVisible();
    expect(await tools.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await row.evaluate(el => {
      const label = el.querySelector('.mcp-tool-copy')!.getBoundingClientRect();
      const control = el.querySelector('.task-filter-trigger')!.getBoundingClientRect();
      return label.right <= control.left || label.bottom <= control.top;
    })).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await open('智能体');
    const agentRule = page.locator('.agent-detail .mcp-rule-row').filter({ hasText: serviceName });
    const allowAgent = agentRule.getByRole('switch', { name: '允许此智能体使用服务' });
    await expect(allowAgent).toHaveAttribute('aria-checked', 'true');
    await allowAgent.click();
    await agentRule.getByRole('button', { name: '保存规则' }).click();
    await expect(agentRule).toContainText('已禁止');
    const agentDenied = await send(sessionId, 'agent-denied');
    await agentDenied.wait();
    expect((await facts()).calls.some(item => item.identity.toolCallId === agentDenied.commandId)).toBe(false);

    const projectName = `策略项目 ${randomUUID().slice(0, 8)}`;
    expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name: projectName } })).status()).toBe(201);
    await open('项目');
    await page.getByRole('list', { name: '项目列表' }).getByRole('button', { name: projectName }).click();
    await expect(page.getByRole('main', { name: '项目', exact: true }).locator('.mcp-rule-row').filter({ hasText: serviceName })).toContainText('通用执行 · 已禁止');

    await openPanel(page, 'home');
    const capabilities = await openCapabilities(page.locator('.assistant-composer:visible'));
    await capabilities.getByRole('button', { name: '会话授权' }).click();
    const authorization = page.getByRole('dialog', { name: '「全局 Multivac」的授权' });
    const coordinatorRule = authorization.locator('.mcp-rule-row').filter({ hasText: serviceName }).filter({ has: page.getByRole('switch', { name: '在全局 Multivac 停用' }) });
    await coordinatorRule.getByRole('switch').click();
    await coordinatorRule.getByRole('button', { name: '保存规则' }).click();
    await expect(coordinatorRule).toContainText('已禁止');
  } finally {
    try {
      const saved = (await list()).find(item => item.name === serviceName);
      if (saved && !saved.removed) await request.post(`${fakeApiRoot}/api/mcp/state`, { data: { commandId: randomUUID(), serviceId: saved.serviceId, revision: saved.revision, action: 'remove' } });
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});
