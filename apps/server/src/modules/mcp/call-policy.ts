import type { McpCallPolicy, McpEffect, McpPolicySetting, McpTool } from '@multivac/contracts';
import { McpError, mcpFingerprint, type McpReader, type McpTransaction } from './mcp.js';

export const policySettingId = (serviceId: string, toolId: string | null) => mcpFingerprint(['mcp-policy', serviceId, toolId]);
export function policySetting(reader: McpReader, serviceId: string, toolId: string | null) {
  return reader.get('policySetting', policySettingId(serviceId, toolId));
}
export function callPolicy(reader: McpReader, serviceId: string, toolId: string): McpCallPolicy {
  return policySetting(reader, serviceId, toolId)?.policy ?? policySetting(reader, serviceId, null)?.policy ?? 'allow';
}
export function setCallPolicy(tx: McpTransaction, serviceId: string, toolId: string | null,
  patch: { policy?: McpCallPolicy | null; effects?: McpEffect[] | null }, expectedRevision?: number): McpPolicySetting {
  const service = tx.get('service', serviceId);
  if (!service || service.removed) throw new McpError('not-found', 'MCP 服务不存在。', 404);
  const old = policySetting(tx, serviceId, toolId);
  const revision = expectedRevision ?? old?.revision ?? 0;
  const setting = { settingId: policySettingId(serviceId, toolId), serviceId, toolId, policy: old?.policy ?? null,
    ...(old?.effects === undefined ? {} : { effects: old.effects }), ...patch, revision: revision + 1 };
  tx.put('policySetting', setting, revision);
  return setting;
}

export function toolEffects(reader: McpReader, serviceId: string, tool: McpTool): McpEffect[] {
  const setting = policySetting(reader, serviceId, tool.toolId);
  if (setting?.effects) return setting.effects;
  // 旧分类按稳定工具身份解释为提示。保留旧记录，不改变已作出的决定。
  if (setting?.effects === undefined) {
    let latest: { confirmedAt: string; effects: McpEffect[] } | undefined;
    for (let offset = 0; ; offset += 100) {
      const page = reader.list('classification', { serviceId, offset });
      for (const entry of page) if (!entry.revokedAt && entry.toolId === tool.toolId && (!latest || entry.confirmedAt > latest.confirmedAt)) latest = entry;
      if (page.length < 100) break;
    }
    if (latest) return latest.effects;
  }
  if (tool.annotations.readOnlyHint === true) return ['read'];
  if (tool.annotations.destructiveHint === true) return [reader.get('service', serviceId)?.transport.kind === 'stdio' ? 'local-write' : 'external-write'];
  return [];
}
