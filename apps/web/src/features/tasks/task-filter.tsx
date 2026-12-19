import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Check, ChevronDown, type LucideIcon } from 'lucide-react';
import { createPortal } from 'react-dom';

/** count 为该选项下的条目数，显示在选项右侧，不进入触发器。 */
export type TaskFilterOption = { id: string; label: string; description?: string; disabled?: boolean; icon?: LucideIcon; divider?: boolean; tone?: string; count?: number | undefined };

/** 全站自绘下拉（筛选与表单字段共用，代替原生 select），支持方向键、首尾跳转与输入定位。 */
export function TaskFilter({ label, name, icon: Icon, value, options, onChange, appearance = 'filter', disabled = false, portal = false, floating = appearance === 'field' || portal, className, describedBy, invalid }: {
  label: string; name: string; icon: LucideIcon; value: string;
  options: TaskFilterOption[]; onChange: (id: string) => void;
  appearance?: 'filter' | 'field'; disabled?: boolean; floating?: boolean;
  // 滚动与容器查询可能限制固定弹层；需要时挂到页面根部，其他选择器保留原来的层级。
  portal?: boolean;
  /** 附加在外层的样式类，如紧凑字段 compact-select。 */
  className?: string;
  /** 表单行的说明与错误，与原生控件一样经触发器朗读。 */
  describedBy?: string; invalid?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const root = useRef<HTMLDivElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const search = useRef({ text: '', at: 0 });
  const listId = useId();
  const selected = options.find((option) => option.id === value) || options[0]!;

  useLayoutEffect(() => {
    if (!open || !floating) return;
    // 表单选择菜单在窗口内定位，避免被可滚动正文裁切，同时保留模态层内的焦点顺序。
    function position() {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const upward = below < 180 && above > below;
      // 紧凑触发器较窄，菜单至少留出可读宽度。
      const width = Math.min(Math.max(rect.width, 200), window.innerWidth - 32);
      setMenuStyle({
        position: 'fixed', width, left: Math.max(16, Math.min(rect.left, window.innerWidth - width - 16)),
        top: upward ? 'auto' : rect.bottom + 8,
        bottom: upward ? window.innerHeight - rect.top + 8 : 'auto',
        maxHeight: Math.max(80, Math.min(380, upward ? above : below)),
      });
    }
    position();
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open, floating]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (!root.current?.contains(event.target as Node) && !menuRoot.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIndex]?.focus({ preventScroll: true });
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open, activeIndex]);

  function show(index = options.findIndex((option) => option.id === value)) {
    search.current = { text: '', at: 0 };
    setActiveIndex(index >= 0 && !options[index]?.disabled ? index : Math.max(0, options.findIndex((option) => !option.disabled)));
    setOpen(true);
  }

  function choose(id: string) {
    if (disabled || options.find((option) => option.id === id)?.disabled) return;
    onChange(id);
    setOpen(false);
    trigger.current?.focus();
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      // 跳过不可用选项，方向键与首尾跳转都落在可以选择的项上。
      const enabled = options.flatMap((option, index) => option.disabled ? [] : [index]);
      if (!enabled.length) return;
      setActiveIndex((index) => event.key === 'Home' ? enabled[0]! : event.key === 'End' ? enabled.at(-1)!
        : enabled[(enabled.indexOf(index) + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length]!);
    } else if (event.key === 'Tab') {
      // 焦点先回到触发器，浏览器随后按正常顺序移至下一个控件。
      setOpen(false);
      trigger.current?.focus();
    } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const text = (now - search.current.at < 700 ? search.current.text : '') + event.key.toLowerCase();
      search.current = { text, at: now };
      const index = options.findIndex((option) => !option.disabled && option.label.toLowerCase().startsWith(text));
      if (index >= 0) setActiveIndex(index);
    }
  }

  const menu = open ? <div ref={menuRoot} id={listId} className={`task-filter-menu ${appearance}`} style={floating ? menuStyle : undefined} role="listbox" aria-label={name} onKeyDown={navigate}>
    <div className="task-filter-menu-heading" role="presentation">选择{label}</div>
    {options.map((option, index) => {
      const OptionIcon = option.icon || Icon;
      return <button type="button" key={option.id} ref={(element) => { optionRefs.current[index] = element; }} role="option" aria-selected={option.id === value} disabled={option.disabled} tabIndex={index === activeIndex ? 0 : -1} className={`task-filter-option ${option.id === value ? 'selected' : ''} ${option.divider ? 'divider' : ''}`} onFocus={() => setActiveIndex(index)} onClick={() => choose(option.id)}><OptionIcon className={option.tone || ''} aria-hidden="true" /><span className={option.description ? 'task-filter-option-copy' : undefined}>{option.label}{option.description && <small>{option.description}</small>}</span>{option.count !== undefined && <span className="task-filter-count">{option.count}</span>}{option.id === value && <Check className="task-filter-check" aria-hidden="true" />}</button>;
    })}
  </div> : null;

  return <div ref={root} className={`task-panel-filter ${appearance} ${appearance === 'filter' && value !== 'all' ? 'active' : ''} ${open ? 'open' : ''} ${className ?? ''}`}>
    <button ref={trigger} type="button" className="task-filter-trigger" disabled={disabled} aria-label={`${name}：${selected.label}`} aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => open ? setOpen(false) : show()} onKeyDown={(event) => {
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); show(); }
    }}><Icon aria-hidden="true" />{appearance === 'filter' && <span className="task-filter-label">{label}</span>}<span className="task-filter-value" title={selected.label}>{selected.label}</span><ChevronDown className="task-filter-chevron" aria-hidden="true" /></button>
    {menu && (portal && floating ? createPortal(menu, document.body) : menu)}
  </div>;
}
