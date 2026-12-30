export interface McpStaticCredentials {
  bearer: string | null;
  headers?: Record<string, string>;
  environment: Record<string, string>;
}

const RESERVED_MCP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
]);

/** 合法的 HTTP 请求头名称（RFC 7230 token），且不能覆盖传输与 MCP 协议保留头。 */
export function isMcpHeaderName(name: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/u.test(name) && !RESERVED_MCP_HEADERS.has(name.toLowerCase());
}

/** 合法的 HTTP 请求头值：禁止换行或空字符，长度有界。 */
export function isMcpHeaderValue(name: string, value: unknown): value is string {
  return isMcpHeaderName(name) && typeof value === 'string' && value.length <= 16000 && !/[\r\n\0]/u.test(value);
}

export function isMcpEnvironmentKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key);
}

export function isMcpEnvironmentValue(key: string, value: unknown): value is string {
  return isMcpEnvironmentKey(key) && !/^(PATH|HOME|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|OPENSSL_CONF|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMDATA|HOMEDRIVE|HOMEPATH)$/iu.test(key)
    && typeof value === 'string' && value.length <= 16000 && !value.includes('\0');
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** 草稿仅供交互式导入使用。只将 publicConfig 交给预览和登记。 */
export function splitMcpClientConfig(config: string): { publicConfig: string; credentials: Map<string, McpStaticCredentials> } {
  let root: unknown;
  try { root = JSON.parse(config); } catch { throw new Error('MCP 配置不是有效 JSON。'); }
  const credentials = new Map<string, McpStaticCredentials>();
  if (!isObject(root) || !isObject(root.mcpServers)) return { publicConfig: config, credentials };
  for (const [name, item] of Object.entries(root.mcpServers)) {
    if (!isObject(item)) continue;
    if (item.headers !== undefined) {
      if (item.url === undefined || !isObject(item.headers)) throw new Error('headers 必须是远程 MCP 配置中的对象。');
      const headers = Object.entries(item.headers);
      if (headers.length) {
        if (item.type === 'sse') throw new Error('headers 仅支持远程 Streamable HTTP。');
        if (headers.length > 64) throw new Error('headers 数量超过上限（最多 64 个）。');
        const seen = new Set<string>();
        const privateHeaders: [string, string][] = [];
        for (const [key, value] of headers) {
          if (!isMcpHeaderValue(key, value)) throw new Error('headers 包含保留的请求头、无效的请求头名或值。');
          const lower = key.toLowerCase();
          if (seen.has(lower)) throw new Error('headers 包含重复的请求头名。');
          seen.add(lower);
          if (value !== '') privateHeaders.push([key, value]);
        }
        if (privateHeaders.length) credentials.set(name, { bearer: null, headers: Object.fromEntries(privateHeaders), environment: {} });
      }
      delete item.headers;
    }
    if (item.env === undefined) continue;
    if (item.url !== undefined || !isObject(item.env)) throw new Error('env 必须是 stdio 配置中的对象。');
    const entries = Object.entries(item.env);
    const privateEntries: [string, string][] = [];
    for (const [key, value] of entries) {
      if (!isMcpEnvironmentValue(key, value)) throw new Error('env 包含保留的变量名、无效的变量名或值。');
      if (value !== '') privateEntries.push([key, value]);
    }
    item.env = Object.fromEntries(entries.map(([key]) => [key, '']));
    if (privateEntries.length) credentials.set(name, { bearer: null, environment: Object.fromEntries(privateEntries) });
  }
  return { publicConfig: JSON.stringify(root), credentials };
}
