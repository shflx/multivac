import { Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Tooltip } from '../../components/tooltip.js';

const COPIED_MS = 1500;

export function CodeBlock({ code, language, children, preview, toolbarAction, showCode = true }: {
  code: string;
  language: string;
  children: React.ReactNode;
  preview?: React.ReactNode;
  toolbarAction?: React.ReactNode;
  showCode?: boolean;
}) {
  const [feedback, setFeedback] = useState('');
  const [copying, setCopying] = useState(false);
  const version = useRef(0);
  const feedbackTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    version.current += 1;
    setFeedback('');
    setCopying(false);
    return () => {
      version.current += 1;
      window.clearTimeout(feedbackTimer.current);
    };
  }, [code]);

  const copy = async () => {
    const current = version.current;
    window.clearTimeout(feedbackTimer.current);
    setCopying(true);
    setFeedback('');
    try {
      await navigator.clipboard.writeText(code);
      if (current === version.current) {
        setFeedback('已复制');
        feedbackTimer.current = window.setTimeout(() => setFeedback(''), COPIED_MS);
      }
    } catch {
      if (current === version.current) setFeedback('复制失败，请重试');
    } finally {
      if (current === version.current) setCopying(false);
    }
  };

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-toolbar">
        <span title={language || '纯文本'}>{language || '纯文本'}</span>
        <span className="markdown-copy-feedback" role="status" aria-live="polite">{feedback}</span>
        <div className="markdown-code-actions">
          {toolbarAction}
          <Tooltip content="复制代码">
            <button type="button" aria-label="复制代码" disabled={copying} onClick={() => void copy()}>
              <Copy aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
      {preview}
      {showCode && <pre tabIndex={0} aria-label={`${language || '纯文本'}代码`}>{children}</pre>}
    </div>
  );
}
