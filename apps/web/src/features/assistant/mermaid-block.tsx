import { CodeXml, Workflow } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Tooltip } from '../../components/tooltip.js';
import { CodeBlock } from './code-block.js';
import { MAX_MERMAID_SOURCE, type MermaidImage } from './mermaid-types.js';

export function MermaidBlock({ code, children }: { code: string; children: ReactNode }) {
  const [image, setImage] = useState<MermaidImage | null | undefined>(undefined);
  const [showSource, setShowSource] = useState(false);
  const tooLong = code.length > MAX_MERMAID_SOURCE;

  useEffect(() => {
    if (tooLong) return;
    const controller = new AbortController();
    const { signal } = controller;
    void import('./mermaid-renderer.js')
      .then(({ renderMermaid }) => renderMermaid(code, signal))
      .then((result) => { if (!signal.aborted) setImage(result); })
      .catch(() => { if (!signal.aborted) setImage(null); });
    return () => controller.abort();
  }, [code, tooLong]);

  const notice = tooLong ? 'Mermaid 源码过长，已显示源码。'
    : image === null ? '无法渲染 Mermaid 图表，已显示源码。' : '';

  const toggleLabel = showSource ? '查看图表' : '查看源码';
  return <CodeBlock code={code} language="mermaid" showCode={!image || showSource} toolbarAction={image &&
    <Tooltip content={toggleLabel}>
      <button type="button" aria-label={toggleLabel} onClick={() => setShowSource(current => !current)}>
        {showSource ? <Workflow aria-hidden="true" /> : <CodeXml aria-hidden="true" />}
      </button>
    </Tooltip>
  } preview={
    notice ? <div className="markdown-mermaid-notice" role="status">{notice}</div>
      : image && !showSource && <div className="markdown-mermaid-scroll" tabIndex={0} role="region" aria-label="Mermaid 图表">
        <img src={image.src} alt={image.alt} width={Math.ceil(image.width)} height={Math.ceil(image.height)}
          onError={() => setImage(null)} />
      </div>
  }>{children}</CodeBlock>;
}
