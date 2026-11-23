import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * 统一的展开区：标题行整行可点，右侧箭头随展开旋转。基于原生 details，保留键盘与读屏语义。
 * section 用于详情底部的整段折叠，inline 用于属性取值、列表内的轻量折叠。
 */
export function Disclosure({ summary, meta, open, variant = 'inline', className = '', children }: {
  summary: ReactNode; meta?: ReactNode | undefined; open?: boolean | undefined; variant?: 'section' | 'inline'; className?: string;
  children: ReactNode;
}) {
  return <details className={`disclosure ${variant} ${className}`} open={open}>
    <summary><span className="disclosure-title">{summary}</span>{meta !== undefined && <small className="disclosure-meta">{meta}</small>}<ChevronDown className="disclosure-chevron" aria-hidden="true" /></summary>
    <div className="disclosure-body">{children}</div>
  </details>;
}
