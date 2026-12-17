import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Blocks, X } from 'lucide-react';
import { Tooltip } from '../../components/tooltip.js';
import './composer-add-menu.css';
import './composer-capabilities-panel.css';

export type ComposerCapabilitySectionId = 'skill' | 'agent' | 'mcp';

export interface ComposerCapabilitySection {
  id: ComposerCapabilitySectionId;
  label: string;
  attention?: boolean;
  content: ReactNode;
}

/**
 * 输入区“能力”纯图标入口与紧凑单行菜单：
 * 一次点击直接列出智能体、Skill、MCP 三个分组，不折叠、固定宽度、紧贴按钮正上方展开。
 */
export function ComposerCapabilitiesMenu({
  open,
  sections,
  filter = '',
  attention = false,
  onToggle,
  onFilterChange,
  onClose,
}: {
  open: boolean;
  sections: ComposerCapabilitySection[];
  filter?: string;
  attention?: boolean;
  onToggle: () => void;
  onFilterChange?: (updater: (current: string) => string) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open, onClose]);

  if (!sections.length) return null;

  const title = attention ? '能力（有 MCP 状态提醒）' : '能力：智能体、Skill、MCP';

  return <div className="composer-add" ref={rootRef}>
    <Tooltip content={title} side="top">
      <button
        type="button"
        className="icon-button composer-capabilities-trigger"
        aria-label={title}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        <Blocks aria-hidden="true" />
        {attention && <span className="composer-add-attention" aria-hidden="true" />}
      </button>
    </Tooltip>
    {open && <div
      ref={panelRef}
      id={panelId}
      className="composer-capabilities-panel"
      role="dialog"
      aria-label="会话能力"
      tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (filter && onFilterChange) {
            onFilterChange(() => '');
            return;
          }
          onClose();
          return;
        }
        if (!onFilterChange) return;
        if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
        if (event.key === 'Backspace') {
          event.preventDefault();
          onFilterChange(value => value.slice(0, -1));
        } else if (event.key.length === 1 && !/\s/.test(event.key)) {
          event.preventDefault();
          onFilterChange(value => value + event.key);
        }
      }}
    >
      {filter && onFilterChange && (
        <div className="composer-capabilities-filter" role="status">
          <span>筛选：{filter}</span>
          <button type="button" aria-label="清空筛选" onClick={() => onFilterChange(() => '')}>
            <X aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="composer-capabilities-scroll">
        {sections.map(section => (
          <section key={section.id} className="composer-capabilities-section" aria-label={section.label}>
            {section.content}
          </section>
        ))}
      </div>
    </div>}
  </div>;
}
