import type { ButtonHTMLAttributes } from 'react';
import { Tooltip } from '../../components/tooltip.js';

/** 复用全局顶层 Tooltip，避免提示被列表滚动区域裁切。 */
export function TaskIconButton({ label, className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <Tooltip content={label}>
      <button type="button" className={`icon-button ${className}`} aria-label={label} {...props}>
        {children}
      </button>
    </Tooltip>
  );
}
