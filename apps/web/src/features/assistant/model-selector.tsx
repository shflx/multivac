import { Check, ChevronDown, Cpu, Settings2, ArrowRight, Brain } from 'lucide-react';
import { focusableWithin } from '../../components/focus-trap.js';
import { Tooltip } from '../../components/tooltip.js';
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { CoordinatorThinkingLevel, ModelConnectionCheck } from '@multivac/contracts';
import { THINKING_LEVEL_LABELS } from '../models/model-profile-view.js';
import { TaskFilter } from '../tasks/task-filter.js';
import { ContextPie, ContextUsageSection, contextUsageSummary } from './context-panel.js';
import type { SessionContext } from './session-context.js';
import { useSessionModel, type SessionModelChange } from './session-model.js';

const connectionLabels: Record<ModelConnectionCheck['status'], string> = {
  passed: '通过', failed: '失败', checking: '检查中', 'timed-out': '超时', cancelled: '已取消', invalidated: '检查已失效', expired: '检查已过期',
};

/** 会话模型选择器：只负责呈现与弹层交互，选模状态与命令来自共享的会话选模控制器。 */
export function ModelSelector({ active, running, onManage, context, compact = false, portal = false, menuId = 'assistant-model-menu' }: {
  active: boolean; running: boolean; onManage?: (() => void) | undefined;
  /** 传入会话上下文时，以实时占用圆饼替代静态芯片图标，并在弹层内展示上下文详情。 */
  context?: SessionContext | undefined;
  /** 紧凑形态用于窄栏：触发器只显示模型名，推理等级收进弹层。 */
  compact?: boolean;
  /** 阅读等有裁切容器的嵌入场景，菜单挂到视口并跟随触发器定位。 */
  portal?: boolean;
  /** 弹层 id；同一页面存在多个选择器时须各不相同。 */
  menuId?: string;
}) {
  const { data, busy, error, readError, refresh, change: submitChange, reportError } = useSessionModel();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [popupStyle, setPopupStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  const originalFocus = useRef<HTMLElement | null>(null);

  useEffect(() => { if (active) void refresh(); else setOpen(false); }, [active, refresh]);
  useEffect(() => {
    if (!open) return;
    // 推理等级的下拉菜单挂在页面根部，点它和在它里面按 Esc 都不算离开弹层。
    const inLevelMenu = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest('.task-filter-menu'));
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node) && !inLevelMenu(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || inLevelMenu(event.target)) return;
      // 提交时禁用选项可能让焦点退回 body 或会话容器；仍允许 Esc 关闭菜单，不拦截其他浮层内的按键。
      if (!portal && !(event.target instanceof Node && event.target.contains(root.current))) return;
      event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true); };
  }, [open, portal]);

  useLayoutEffect(() => {
    if (!portal || !open) return;
    const position = () => {
      const rect = trigger.current?.getBoundingClientRect(); if (!rect) return;
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0, left = viewport?.offsetLeft ?? 0;
      const bottom = top + (viewport?.height ?? innerHeight), right = left + (viewport?.width ?? innerWidth);
      const above = rect.top - top > bottom - rect.bottom;
      const maxHeight = Math.max(80, (above ? rect.top - top : bottom - rect.bottom) - 20);
      const height = Math.min(popup.current?.scrollHeight ?? 400, maxHeight);
      setPopupStyle({ position: 'fixed', visibility: 'visible', zIndex: 100, bottom: 'auto', width: Math.min(330, right - left - 24), maxHeight,
        left: Math.max(left + 12, Math.min(rect.left, right - Math.min(330, right - left - 24) - 12)),
        top: above ? Math.max(top + 12, rect.top - height - 8) : rect.bottom + 8 });
    };
    const observer = new ResizeObserver(position); if (trigger.current) observer.observe(trigger.current); if (popup.current) observer.observe(popup.current);
    position(); window.addEventListener('resize', position); window.addEventListener('scroll', position, true);
    visualViewport?.addEventListener('resize', position); visualViewport?.addEventListener('scroll', position);
    return () => { observer.disconnect(); window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true); visualViewport?.removeEventListener('resize', position); visualViewport?.removeEventListener('scroll', position); };
  }, [portal, open, data]);

  async function change(value: SessionModelChange) {
    if (running) return;
    if ('profileId' in value) {
      const current = data?.selection;
      const option = data?.options.find((candidate) => candidate.profileId === value.profileId);
      // 重选已生效的模型只保留面板，便于继续调整推理等级；配置变化时仍允许重新应用。
      if (current?.availability.available && option && option.profileId === current.profileId &&
          option.provider === current.provider && option.modelId === current.modelId) return;
    }
    // 选择模型后保留面板，用户可接着调整推理等级或继续选择其他模型。
    await submitChange(value);
  }

  const selection = data?.selection;
  const selected = data?.options.find((option) => option.profileId === selection?.profileId);
  const title = selected && selected.provider === selection?.provider && selected.modelId === selection.modelId
    ? selected.displayName : selection?.modelId || '未读取模型';
  const disabledReason = busy ? '模型选择正在提交或对账，暂不能发送或继续切换。'
    : running || data?.running ? data?.disabledReason ?? '会话运行中（包含重试与压缩），暂不能切换。' : data?.disabledReason ?? null;

  const menu = open && <div ref={popup} className={`model-selector-menu${portal ? ' model-selector' : ''}`} style={portal ? popupStyle : undefined} id={menuId} aria-label="会话模型选择" onKeyDown={event => {
      if (!portal || event.key !== 'Tab' || !popup.current) return;
      const items = focusableWithin(popup.current);
      if (event.target === (event.shiftKey ? items[0] : items.at(-1))) {
        event.preventDefault(); setOpen(false); trigger.current?.focus({ preventScroll: true });
      }
    }}>
      <div className="model-selector-heading"><span>当前会话模型</span><strong title={title}>{title}</strong></div>
      {context && <ContextUsageSection context={context} />}
      {selection?.source === 'base' && <p className="model-selector-note">内置模型 / {selection.provider} / {selection.modelId}</p>}
      {disabledReason && <p role="status" className="model-selector-note">{disabledReason}</p>}
      {(readError || error || selection?.availability.message) && <p role="alert" className="model-selector-error">{readError ?? error ?? selection?.availability.message}</p>}
      <div className="model-options">
        {data?.options.length === 0 && <p className="model-selector-note">尚无模型配置。</p>}
        {data?.options.map((option) => {
          const status = `${option.availability.authenticated ? '已认证' : '未认证'} · ${option.availability.available ? '可用' : '不可用'} · 连接${option.connection ? connectionLabels[option.connection.status] : '未测试'}`;
          const badge = !option.availability.available
            ? option.availability.authenticated ? '不可用' : '未配置'
            : option.connection?.status === 'failed' ? '连接失败'
              : option.connection?.status === 'timed-out' ? '连接超时'
                : option.connection?.status === 'checking' ? '检查中' : null;
          return <div key={option.profileId} className="model-option">
          <Tooltip content={`${option.displayName}\n${option.provider} / ${option.modelId}\n${status}${option.availability.message ? `\n${option.availability.message}` : ''}`}>
            <button type="button" className={option.profileId === selection?.profileId ? 'selected' : ''}
              disabled={Boolean(disabledReason) || Boolean(readError)}
              aria-describedby={`${menuId}-status-${option.profileId}`}
              data-unavailable={!option.availability.available}
              onClick={() => option.availability.available ? void change({ profileId: option.profileId })
                : reportError(option.availability.message ?? '当前模型不可用，请进入管理页面修复。')}>
              <Cpu aria-hidden="true" /><span className="model-option-copy"><strong>{option.displayName}</strong><small>{option.provider} / {option.modelId}</small></span>
              <span className="model-option-indicator">
                {badge && <em>{badge}</em>}
                {option.profileId === selection?.profileId && <Check aria-label="已选择" />}
              </span>
            </button>
          </Tooltip>
          <small id={`${menuId}-status-${option.profileId}`} className="model-option-status sr-only">{status}</small>
        </div>;
        })}
      </div>
      <div className="thinking-select"><span>推理等级</span><TaskFilter label="推理等级" name="推理等级" icon={Brain} appearance="field" className="compact-select" portal
        value={selection?.thinkingLevel ?? ''}
        disabled={Boolean(disabledReason) || !selection?.availability.available || Boolean(readError)}
        options={selection?.availableThinkingLevels.length
          ? selection.availableThinkingLevels.map((level) => ({ id: level, label: THINKING_LEVEL_LABELS[level] }))
          : [{ id: selection?.thinkingLevel ?? '', label: '等级不可读取' }]}
        onChange={(id) => void change({ thinkingLevel: id as CoordinatorThinkingLevel })} /></div>
      {onManage && <button type="button" className="manage-models-link" data-shell-navigation onClick={() => {
        setOpen(false);
        if (originalFocus.current?.isConnected) originalFocus.current.focus({ preventScroll: true });
        onManage();
      }}><Settings2 aria-hidden="true" />管理模型配置<ArrowRight aria-hidden="true" /></button>}
    </div>;

  return <div className={`model-selector${compact ? ' compact' : ''}`} ref={root} onKeyDown={(event) => {
    if (event.key === 'Escape') { setOpen(false); trigger.current?.focus({ preventScroll: true }); event.stopPropagation(); }
  }}>
    <Tooltip content={disabledReason ?? (context ? `${title} · ${contextUsageSummary(context)}` : title)} side="top">
      <button type="button" ref={trigger} className="model-selector-trigger" aria-label={context ? '当前会话模型与上下文' : '当前会话模型'}
        aria-expanded={open} aria-controls={menuId}
        onPointerDown={() => { if (!open && document.activeElement instanceof HTMLElement) originalFocus.current = document.activeElement; }}
        onClick={() => { const next = !open; setOpen(next); void refresh(); if (next) void context?.refresh(); }}
        onKeyDown={event => {
          if (portal && open && event.key === 'Tab' && !event.shiftKey && popup.current) {
            const first = focusableWithin(popup.current)[0];
            if (first) { event.preventDefault(); first.focus({ preventScroll: true }); }
          }
        }}>
        {context ? <ContextPie context={context} /> : <Cpu className="model-selector-cpu" aria-hidden="true" />}<span className="model-selector-name">{title}</span>
        <small>{selection ? THINKING_LEVEL_LABELS[selection.thinkingLevel] : '未知'}</small><ChevronDown aria-hidden="true" />
      </button>
    </Tooltip>
    {portal && menu ? createPortal(menu, document.body) : menu}
  </div>;
}
