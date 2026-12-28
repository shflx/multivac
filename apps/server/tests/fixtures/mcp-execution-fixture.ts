import type { McpExecutionHost } from '../../src/application/mcp-execution-service.js';
import { McpExecutionService } from '../../src/application/mcp-execution-service.js';
import { McpConnections } from '../../src/modules/mcp/connections.js';
import type { McpMessage, McpWire } from '../../src/modules/mcp/client.js';
import { setCallPolicy } from '../../src/modules/mcp/call-policy.js';
import { mcpFingerprint } from '../../src/modules/mcp/mcp.js';
import { mcpFixture } from './mcp-fixture.js';

export async function mcpExecutionFixture(options: { resources?: boolean } = {}) {
  const f = mcpFixture(), sent: McpMessage[] = [], state = { hang: false, changed: false, opened: 0, directory: '/workspace', hangResource: false, resourceText: '资源正文 fixture-secret', resourceMimeType: 'text/plain', resourceRevision: 1 };
  const wireControl: { tools?: unknown[]; notify?: () => void; disconnect?: () => void; beforeCall?: () => void; afterCall?: (accountId: string) => void; onList?: () => Promise<void>; checkCatalog?: () => Promise<void>; failClose?: boolean } = {};
  const context: ReturnType<McpExecutionHost['context']> = { sessionId: 'session', projectId: null, agentId: null, taskId: null, runId: null,
    host: 'work', transportAllowed: true, accountId: null, workingDirectory: '/workspace' };
  const leases: string[] = [];
  const host: McpExecutionHost = { context: id => ({ ...context, sessionId: id, workingDirectory: state.directory }), transport: () => true,
    lease(_id, phase) { leases.push(phase); return 2_000_000; }, async redactor() { return text => text.replaceAll('fixture-secret', '[已隐藏]'); } };
  const connections = new McpConnections(f.repository, { async assertCatalog() { await wireControl.checkCatalog?.(); }, async open(_service, account) {
    state.opened++; let receive: (message: McpMessage) => void, disconnected: () => void;
    const wire: McpWire = {
      async start(data, exit) { receive = data; disconnected = exit;
        wireControl.disconnect = exit;
        wireControl.notify = () => receive({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); },
      async send(message, _signal, beforeSend) {
        if (message.method === 'tools/call') wireControl.beforeCall?.();
        beforeSend?.();
        sent.push(message);
        if (message.method === 'tools/call') wireControl.afterCall?.(account.accountId);
        if (message.id === undefined || state.hang && message.method === 'tools/call' || state.hangResource && message.method === 'resources/read') return;
        const { toolId: _id, definitionVersion: _version, ...tool } = f.tool;
        const params = message.params as { uri?: string; cursor?: string } | undefined;
        const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, ...(options.resources ? { resources: {} } : {}) } }
          : message.method === 'resources/list' ? { resources: [{ uri: params?.cursor ? 'fixture://resource/second' : 'fixture://resource/main', name: '测试资源', description: `版本 ${state.resourceRevision}`, mimeType: 'text/plain' }], ...(params?.cursor ? {} : { nextCursor: 'second' }) }
          : message.method === 'resources/templates/list' ? { resourceTemplates: [{ uriTemplate: params?.cursor ? 'fixture://other/{id}' : 'fixture://resource/{id}', name: '资源模板', mimeType: 'text/plain' }], ...(params?.cursor ? {} : { nextCursor: 'second' }) }
          : message.method === 'resources/read' ? { contents: [{ uri: params?.uri, text: state.resourceText, mimeType: state.resourceMimeType }] }
          : message.method === 'tools/list' ? { tools: wireControl.tools ?? [{ ...tool, description: state.changed ? '新定义' : tool.description }] }
          : { content: [{ type: 'text', text: '实际结果 fixture-secret' }] };
        if (message.method === 'tools/list') await wireControl.onList?.();
        queueMicrotask(() => receive({ jsonrpc: '2.0', id: message.id, result }));
      }, async close() { if (wireControl.failClose) throw Error(); disconnected(); },
    };
    return wire;
  } });
  const mcp = new McpExecutionService(f.repository, connections, host);
  const live = await connections.connect('service', 'account', { sessionId: 'session', host: 'work' });
  const policy = (value: 'allow' | 'ask' | 'deny', toolId: string | null = null) => {
    const command = `fixture-policy-${f.repository.list('policySetting').reduce((sum, item) => sum + item.revision, 0)}`;
    f.repository.commit(command, mcpFingerprint(command), new Date().toISOString(), tx => setCallPolicy(tx, 'service', toolId, { policy: value }));
  };
  return { ...f, mcp, host, connections, live, policy, sent, wireControl, state, context, leases, async dispose() { await mcp.close(); f.close(); } };
}
export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise<void>(resolve => setImmediate(resolve)); }
  throw new Error('等待条件未满足');
}
