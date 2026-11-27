import type { McpCatalog, McpManagementDetail, McpManagementList, McpService } from '@multivac/contracts';

export class McpRequestError extends Error {
  constructor(message: string, readonly unknown: boolean) { super(message); }
}
export async function mcpApi<T>(path = '', input?: unknown): Promise<T> {
  let response: Response;
  try { response = await fetch('/api/mcp' + path, input === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }); }
  catch { throw new McpRequestError('请求响应未知；请先读取当前事实，勿重新执行。', true); }
  let body: unknown;
  try { body = await response.json(); } catch { throw new McpRequestError('响应无法核对，请先读取当前事实。', true); }
  if (!response.ok) {
    const error = (body as { error?: { message?: string; code?: string } }).error;
    throw new McpRequestError(error?.message ?? 'MCP 请求未完成。', response.status >= 500 || error?.code === 'result-unknown');
  }
  return body as T;
}
export const mcpCommand = () => crypto.randomUUID();
export async function listMcpServices(): Promise<McpService[]> {
  const result: McpService[] = [];
  let offset: number | null = 0;
  do { const page: McpManagementList = await mcpApi(`?offset=${offset}`); result.push(...page.services); offset = page.nextOffset; } while (offset !== null);
  return result;
}
export function mcpStateLabel(value: string): string {
  return ({ connecting: '正在连接', connected: '已连接', disconnected: '已断开', closing: '正在关闭', closed: '本地已关闭',
    prepared: '等待许可', running: '正在调用', succeeded: '成功', failed: '失败', 'cancel-requested': '已请求取消', cancelled: '已取消', unknown: '结果未知',
    ready: '就绪', unconfigured: '未配置', 'login-required': '需要登录', 'refresh-required': '需要刷新', revoked: '已撤销' } as Record<string, string>)[value] ?? value;
}
/** 连接与调用的错误码改写为可读说明，不直接显示内部标识。 */
export function mcpErrorLabel(code: string): string {
  return ({ 'not-found': '服务或对象不存在', conflict: '版本冲突', 'invalid-config': '配置无效', 'unsupported-transport': '不支持此传输方式',
    'unsupported-protocol': '协议版本不受支持', 'credential-unavailable': '凭据不可用', 'identity-changed': '服务身份已变化', 'catalog-changed': '工具目录已变化',
    'rule-denied': '被规则拒绝', 'classification-required': '需先确认工具效果', 'authorization-required': '需要调用许可', 'authorization-invalid': '许可已失效',
    'connection-failed': '连接失败', timeout: '超时', cancelled: '已取消', 'result-unknown': '结果未知', 'limit-exceeded': '超出限制' } as Record<string, string>)[code] ?? '出现错误';
}
/** 支持执行的会话中的 stdio 以用户身份运行；连接确认前须明确告知。 */
export const MCP_LOCAL_PROCESS_NOTICE = '此服务将以你的身份在本机运行，可联网、可启动子进程；请只连接你信任的服务。';
export const mcpRunsAsUser = (preview: { transport: { kind: string }; host: string }) => preview.transport.kind === 'stdio';
export const MCP_EFFECTS = ['read', 'local-write', 'external-write', 'data-transfer'] as const;
export const MCP_EFFECT_LABELS = { read: '读取', 'local-write': '本地写入', 'external-write': '外部写入', 'data-transfer': '数据外传' };
/** 传输方式的展示名称：列表与预览中替代协议标识。 */
export function mcpTransportLabel(kind: McpService['transport']['kind']): string {
  return ({ stdio: '本地命令', 'streamable-http': '远程 HTTP', 'legacy-sse': '旧版 SSE' } as const)[kind];
}
/** 仍然有效的工具分类：账号、配置、目录与工具定义版本都与当前一致且未撤销；任一变化都使旧分类失效。 */
export function applicableClassifications(detail: McpManagementDetail, catalog: McpCatalog, tool: McpCatalog['tools'][number]) {
  return detail.classifications.filter(value => detail.accounts.some(account => account.accountId === catalog.accountId && account.revision === catalog.accountRevision)
    && value.toolId === tool.toolId && value.accountId === catalog.accountId && value.accountRevision === catalog.accountRevision
    && value.configVersion === detail.service.configVersion && value.catalogVersion === catalog.version && value.definitionVersion === tool.definitionVersion && !value.revokedAt);
}
