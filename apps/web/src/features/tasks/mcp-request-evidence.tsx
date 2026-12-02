import type { InboxItem } from '@multivac/contracts';
import { MCP_EFFECT_LABELS } from '../mcp/mcp-api.js';

/**
 * MCP 调用许可的证据卡片：主区仅展示做决定所需的核心信息（工具、参数、效果提示），
 * 传输命令与版本哈希折叠在底部的技术详情中。
 */
export function McpRequestEvidence({ request }: { request: NonNullable<InboxItem['mcp']> }) {
  const operation = request.operation;
  const transport = operation.transport.kind === 'stdio'
    ? [operation.transport.command, ...operation.transport.args].join(' ')
    : operation.transport.url;
  const hasArgs = Object.keys(request.arguments).length > 0;

  return <section className="inbox-evidence">
    <dl className="inbox-fact-card">
      <div><dt>服务与工具</dt><dd><strong>{operation.serviceName}</strong><span className="inbox-fact-sep">/</span><code>{operation.toolName}</code></dd></div>
      <div><dt>效果提示</dt><dd>{request.effects.map(effect => MCP_EFFECT_LABELS[effect]).join('、') || '无效果提示'}</dd></div>
      <div><dt>有效期</dt><dd>{new Date(request.expiresAt).toLocaleString()}</dd></div>
    </dl>

    {hasArgs && <div className="inbox-block">
      <div className="inbox-section-label">调用参数</div>
      <pre className="inbox-output-preview">{JSON.stringify(request.arguments, null, 2)}</pre>
    </div>}

    <details className="inbox-tech-details">
      <summary>技术详情</summary>
      <dl className="inbox-tech-facts">
        <div><dt>来源</dt><dd>{operation.source}</dd></div>
        <div><dt>账号</dt><dd>{operation.accountLabel}</dd></div>
        <div><dt>执行目录</dt><dd><code>{request.identity.workingDirectory}</code></dd></div>
        <div><dt>命令或地址</dt><dd><code>{transport}</code></dd></div>
        <div><dt>版本校验</dt><dd><code>{request.identity.configVersion}</code> · <code>{request.identity.definitionVersion}</code></dd></div>
      </dl>
    </details>
  </section>;
}
