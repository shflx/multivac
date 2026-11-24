export interface McpStaticCredentials {
  bearer: string | null;
  environment: Record<string, string>;
}

export function isMcpEnvironmentKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key);
}

export function isMcpEnvironmentValue(key: string, value: unknown): value is string {
  return isMcpEnvironmentKey(key) && !/^(PATH|HOME|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|OPENSSL_CONF|TMPDIR)$/u.test(key)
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
        const [key, value] = headers[0]!;
        if (headers.length !== 1 || key.toLowerCase() !== 'authorization') throw new Error('headers 仅支持一个 Authorization 请求头。');
        if (item.type === 'sse') throw new Error('headers.Authorization 仅支持远程 Streamable HTTP。');
        const bearer = typeof value === 'string' && !/[\r\n]/u.test(value) ? /^Bearer +([A-Za-z0-9._~+/-]+=*)$/iu.exec(value)?.[1] : undefined;
        if (!bearer || bearer.length > 16000) throw new Error('headers.Authorization 需要有效的 Bearer 令牌。');
        credentials.set(name, { bearer, environment: {} });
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
