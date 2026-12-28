import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type SyntheticEvent,
} from 'react';
import './tooltip.css';

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right';
export type TooltipAlign = 'start' | 'center' | 'end';

export interface TooltipProps {
  /** 提示文案；为空时直接渲染子元素。 */
  content: ReactNode;
  /** 可选快捷键标签，如 "⌘B" 或 "⌘S"。 */
  shortcut?: string | undefined;
  /** 单个可接收 ref 与焦点的触发元素。 */
  children: ReactElement;
  /** 首选弹出方向，空间不足时自动翻转。 */
  side?: TooltipSide;
  /** 对齐方式。 */
  align?: TooltipAlign;
  /** 与触发元素的间距（px）。 */
  offset?: number;
  /** 首次悬停延迟（ms），键盘聚焦与相邻元素切换会跳过延迟。 */
  delay?: number;
  disabled?: boolean;
  className?: string;
}

const SKIP_DELAY_WINDOW_MS = 300;
const LEAVE_GRACE_MS = 120;

const tooltipGroup: { current: { close: () => void } | null; warmUntil: number; muted: boolean } = {
  current: null,
  muted: false,
  warmUntil: 0,
};

/** 归还焦点但不弹出提示：提示会占用一次 Esc，打断逐层返回。 */
export function focusWithoutTooltip(element: HTMLElement) {
  tooltipGroup.muted = true;
  try { element.focus({ preventScroll: true }); }
  finally { tooltipGroup.muted = false; }
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** 根据当前平台格式化修饰键，例如 modShortcut('B') -> Mac 上为 "⌘B"，其它平台为 "Ctrl+B"。 */
export function modShortcut(key: string): string {
  return IS_MAC ? `⌘${key}` : `Ctrl+${key}`;
}

export function Tooltip({
  content,
  shortcut,
  children,
  side = 'bottom',
  align = 'center',
  offset = 6,
  delay = 450,
  disabled = false,
  className,
}: TooltipProps) {
  const uid = useId();
  const tipId = `${uid}-tip`;
  const keysId = `${uid}-keys`;
  const triggerRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef(0);
  const blockedRef = useRef(false);

  const [shown, setShown] = useState(false);
  const [instant, setInstant] = useState(false);
  const [quiet, setQuiet] = useState(false);

  const empty = content == null || typeof content === 'boolean' || content === '';
  const open = !disabled && !empty && shown;

  const setOpenRef = useRef<(next: boolean) => void>(() => {});
  setOpenRef.current = (next: boolean) => {
    window.clearTimeout(timerRef.current);
    setShown(next);
  };

  const controllerRef = useRef({ close: () => setOpenRef.current(false) });

  const show = (immediate: boolean) => {
    window.clearTimeout(timerRef.current);
    const el = triggerRef.current;
    if (tooltipGroup.muted || disabled || empty || blockedRef.current || !el || el.getAttribute('aria-expanded') === 'true') return;

    const warm = (tooltipGroup.current && tooltipGroup.current !== controllerRef.current)
      || Date.now() < tooltipGroup.warmUntil;
    if (immediate || warm) {
      setInstant(Boolean(warm));
      setOpenRef.current(true);
    } else {
      timerRef.current = window.setTimeout(() => {
        setInstant(false);
        setOpenRef.current(true);
      }, Math.max(0, delay));
    }
  };

  const hide = (withGrace = false) => {
    window.clearTimeout(timerRef.current);
    if (withGrace) {
      timerRef.current = window.setTimeout(() => setOpenRef.current(false), LEAVE_GRACE_MS);
    } else {
      setOpenRef.current(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const self = controllerRef.current;
    if (tooltipGroup.current && tooltipGroup.current !== self) {
      tooltipGroup.current.close();
    }
    tooltipGroup.current = self;

    const el = triggerRef.current;
    const accessibleName = (el?.getAttribute('aria-label') || el?.textContent || '').trim();
    setQuiet(typeof content === 'string' && content.trim() === accessibleName);

    return () => {
      if (tooltipGroup.current === self) {
        tooltipGroup.current = null;
        tooltipGroup.warmUntil = Date.now() + SKIP_DELAY_WINDOW_MS;
      }
    };
  }, [open, content]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!open || !el) return;
    showPopoverLayer(el);

    const reposition = () => {
      const anchor = triggerRef.current;
      if (anchor) placeTooltip(el, anchor, side, align, offset);
    };
    reposition();

    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reposition);
    observer?.observe(el);

    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      observer?.disconnect();
      hidePopoverLayer(el);
    };
  }, [open, side, align, offset]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      blockedRef.current = true;
      setOpenRef.current(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  if (!isValidElement(children)) return <>{children}</>;

  const ownProps = children.props as Record<string, unknown> & { ref?: Ref<HTMLElement> };
  const wrap = <E extends SyntheticEvent>(name: string, mine: (event: E) => void) => (event: E) => {
    (ownProps[name] as ((e: E) => void) | undefined)?.(event);
    if (!event.defaultPrevented) mine(event);
  };

  const describedBy = [
    ownProps['aria-describedby'],
    open && (quiet ? (shortcut ? keysId : null) : tipId),
  ].filter(Boolean).join(' ') || undefined;

  const isDisabledTrigger = Boolean(ownProps.disabled);

  const trigger = isDisabledTrigger ? (
    <span
      ref={(el) => { triggerRef.current = el; }}
      className="ui-tooltip-disabled-wrap"
      aria-describedby={describedBy}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') show(false);
      }}
      onPointerLeave={(event) => {
        blockedRef.current = false;
        if (event.pointerType !== 'touch') hide(true);
      }}
    >
      {children}
    </span>
  ) : cloneElement(children as ReactElement<Record<string, unknown>>, {
    ref: (el: HTMLElement | null) => {
      triggerRef.current = el;
      const ownRef = ownProps.ref;
      if (typeof ownRef === 'function') ownRef(el);
      else if (ownRef) (ownRef as { current: HTMLElement | null }).current = el;
    },
    'aria-describedby': describedBy,
    onPointerEnter: wrap('onPointerEnter', (event: ReactPointerEvent) => {
      if (event.pointerType !== 'touch') show(false);
    }),
    onPointerLeave: wrap('onPointerLeave', (event: ReactPointerEvent) => {
      blockedRef.current = false;
      if (event.pointerType !== 'touch') hide(true);
    }),
    onPointerDown: wrap('onPointerDown', () => {
      blockedRef.current = true;
      hide();
    }),
    onClick: wrap('onClick', () => {
      blockedRef.current = true;
      hide();
    }),
    onFocus: wrap('onFocus', (event: ReactFocusEvent) => {
      let keyboardFocus = true;
      try {
        keyboardFocus = (event.currentTarget as HTMLElement).matches(':focus-visible');
      } catch {}
      if (keyboardFocus) show(true);
    }),
    onBlur: wrap('onBlur', () => {
      blockedRef.current = false;
      hide();
    }),
  });

  return (
    <>
      {trigger}
      {open && (
        <span
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className={['ui-tooltip', className].filter(Boolean).join(' ')}
          popover="manual"
          data-side={side}
          data-instant={instant || undefined}
          onPointerEnter={() => window.clearTimeout(timerRef.current)}
          onPointerLeave={() => hide(true)}
        >
          <span className="ui-tooltip-text" dir="auto">{content}</span>
          {shortcut && <kbd className="ui-tooltip-keys" id={keysId}>{shortcut}</kbd>}
        </span>
      )}
    </>
  );
}

function showPopoverLayer(el: HTMLElement) {
  if ('showPopover' in el && !el.matches(':popover-open')) {
    el.showPopover();
  }
}

function hidePopoverLayer(el: HTMLElement) {
  if ('hidePopover' in el && el.isConnected && el.matches(':popover-open')) {
    el.hidePopover();
  }
}

function placeTooltip(
  el: HTMLElement,
  trigger: HTMLElement,
  side: TooltipSide,
  align: TooltipAlign,
  gap: number,
) {
  const pad = 8;
  const rect = trigger.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  const width = el.offsetWidth;
  const height = el.offsetHeight;

  const room = {
    bottom: vh - rect.bottom - gap - pad,
    top: rect.top - gap - pad,
    right: vw - rect.right - gap - pad,
    left: rect.left - gap - pad,
  };
  const opposite: Record<TooltipSide, TooltipSide> = {
    top: 'bottom',
    bottom: 'top',
    left: 'right',
    right: 'left',
  };

  let resolvedSide: TooltipSide = side;
  const need = resolvedSide === 'top' || resolvedSide === 'bottom' ? height : width;
  if (room[resolvedSide] < need && room[opposite[resolvedSide]] > room[resolvedSide]) {
    resolvedSide = opposite[resolvedSide];
  }
  if ((resolvedSide === 'left' || resolvedSide === 'right') && room[resolvedSide] < width) {
    resolvedSide = room.top >= height || room.top >= room.bottom ? 'top' : 'bottom';
  }

  let top: number;
  let left: number;
  if (resolvedSide === 'top' || resolvedSide === 'bottom') {
    top = resolvedSide === 'bottom' ? rect.bottom + gap : rect.top - gap - height;
    left = align === 'start'
      ? rect.left
      : align === 'end'
        ? rect.right - width
        : rect.left + rect.width / 2 - width / 2;
    left = Math.min(Math.max(pad, left), vw - pad - width);
  } else {
    left = resolvedSide === 'right' ? rect.right + gap : rect.left - gap - width;
    top = align === 'start'
      ? rect.top
      : align === 'end'
        ? rect.bottom - height
        : rect.top + rect.height / 2 - height / 2;
    top = Math.min(Math.max(pad, top), Math.max(pad, vh - pad - height));
  }

  el.style.top = `${Math.round(top)}px`;
  el.style.left = `${Math.round(left)}px`;
  el.dataset.side = resolvedSide;
}
