import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/** 长内容默认限高并在底部渐隐，超出时才提供“展开全文”；内容异步加载或尺寸变化后重新测量。 */
export function ExpandableContent({ children, maxHeight = 220, expandLabel = '展开全文', collapseLabel = '收起' }: { children: ReactNode; maxHeight?: number; expandLabel?: string; collapseLabel?: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    // 只超出一点时直接完整展示，避免为几行内容出现展开按钮。
    const measure = () => setOverflow(element.scrollHeight > maxHeight + 48);
    measure();
    const observer = new ResizeObserver(measure);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [maxHeight, children]);

  const clamped = overflow && !open;
  return <div className={`expandable-content ${clamped ? 'clamped' : ''}`}>
    <div ref={body} className="expandable-body" style={clamped ? { maxHeight } : undefined}><div>{children}</div></div>
    {overflow && <button type="button" className="expandable-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? collapseLabel : expandLabel}<ChevronDown className="disclosure-chevron" aria-hidden="true" />
    </button>}
  </div>;
}
