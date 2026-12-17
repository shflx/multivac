import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { McpTransport } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';

/**
 * 传输配置代码块：单层细框代码容器，顶栏仅保留 JSON 标识与一键复制。
 * 传入 name 时展示完整可编辑结构；在导入预览等仅需展示传输项的场景可省略 name。
 */
export function McpTransportFacts({ name, transport }: {
  name?: string;
  transport: McpTransport;
}) {
  const [copied, setCopied] = useState(false);
  const rawJson = JSON.stringify(name ? { name, transport } : transport, null, 2);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  function copy() {
    void navigator.clipboard?.writeText(rawJson).then(() => setCopied(true)).catch(() => {});
  }

  return <div className="mcp-code-block">
    <div className="mcp-code-bar">
      <span className="mcp-code-lang">JSON</span>
      <Tooltip content={copied ? '已复制' : '复制配置 JSON'}>
        <button type="button" className="mcp-copy-button" aria-label={copied ? '已复制' : '复制配置 JSON'} onClick={copy}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </button>
      </Tooltip>
    </div>
    <pre className="mcp-code-body">{rawJson}</pre>
  </div>;
}
