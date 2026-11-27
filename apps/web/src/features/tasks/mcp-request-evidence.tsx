import { Check } from 'lucide-react';
import type { InboxItem, McpEffect } from '@multivac/contracts';

const labels: Record<string, string> = { read: '读取', 'local-write': '本地写入', 'external-write': '外部副作用', 'data-transfer': '数据传输' };
const EFFECT_OPTIONS: { value: McpEffect; label: string; hint: string }[] = [
  { value: 'read', label: '读取', hint: '只读取信息，如搜索、查看页面' },
  { value: 'local-write', label: '本地写入', hint: '修改本机文件' },
  { value: 'external-write', label: '外部副作用', hint: '改动外部系统，如提交表单、创建条目' },
  { value: 'data-transfer', label: '数据传输', hint: '把本地内容发送到外部' },
];

/**
 * MCP 调用许可的证据卡片：主区仅展示做决定所需的核心信息（工具、参数、影响确认），
 * 传输命令与版本哈希折叠在底部的技术详情中。
 */
export function McpRequestEvidence({ request, effects, onEffects, disabled }: {
  request: NonNullable<InboxItem['mcp']>;
  effects?: McpEffect[];
  onEffects?: (value: McpEffect[]) => void;
  disabled?: boolean;
}) {
  const operation = request.operation;
  const transport = operation.transport.kind === 'stdio'
    ? [operation.transport.command, ...operation.transport.args].join(' ')
    : operation.transport.url;
  const hasArgs = Object.keys(request.arguments).length > 0;

  return <section className="inbox-evidence">
    <dl className="inbox-fact-card">
      <div><dt>服务与工具</dt><dd><strong>{operation.serviceName}</strong><span className="inbox-fact-sep">/</span><code>{operation.toolName}</code></dd></div>
      {request.effects.length > 0 && <div><dt>工具影响</dt><dd>{request.effects.map(effect => labels[effect] ?? effect).join('、')}</dd></div>}
      <div><dt>有效期</dt><dd>{new Date(request.expiresAt).toLocaleString()}</dd></div>
    </dl>

    {hasArgs && <div className="inbox-block">
      <div className="inbox-section-label">调用参数</div>
      <pre className="inbox-output-preview">{JSON.stringify(request.arguments, null, 2)}</pre>
    </div>}

    {effects && onEffects && <fieldset className="inbox-mcp-effects" disabled={disabled}>
      <legend className="inbox-section-label">确认工具影响（首次调用）</legend>
      <p className="inbox-hint">确认后会保存为该工具版本的分类，后续调用不再询问{request.suggestedEffects?.length ? '；已按服务声明预选，请核对' : ''}。</p>
      <div className="inbox-mcp-effect-options">
        {EFFECT_OPTIONS.map(option => {
          const checked = effects.includes(option.value);
          return <label key={option.value} className={`inbox-mcp-chip${checked ? ' checked' : ''}`} title={option.hint}>
            <input type="checkbox" checked={checked} onChange={event => onEffects(event.target.checked ? [...effects, option.value] : effects.filter(value => value !== option.value))} />
            {checked && <Check aria-hidden="true" />}
            <span>{option.label}</span>
          </label>;
        })}
      </div>
    </fieldset>}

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
