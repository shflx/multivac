import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type UIEventHandler,
} from 'react';
import './scroll-area.css';

export type ScrollAreaProps = Omit<ComponentPropsWithRef<'div'>, 'onScroll'> & {
  /** 允许滚动的方向，默认仅纵向。 */
  orientation?: 'vertical' | 'horizontal' | 'both';
  /** 滚动条显现策略：悬停或滚动时显现 / 仅滚动时显现 / 溢出时常显。 */
  type?: 'hover' | 'scroll' | 'always';
  /** 是否在仍有可滚动内容的一端显示柔和渐隐遮罩。 */
  fade?: boolean;
  /** 最大高度，超出后开始滚动。 */
  maxHeight?: number | string;
  /** 指向实际滚动视口元素的 ref，便于调用 scrollTo 或读取 scrollTop。 */
  viewportRef?: Ref<HTMLDivElement>;
  /** 覆盖视口元素的 tabIndex；默认仅在内容溢出时成为键盘焦点停靠点。 */
  viewportTabIndex?: number;
  /** 透传到实际滚动视口元素的滚动事件。 */
  onScroll?: UIEventHandler<HTMLDivElement>;
};

type Axis = 'y' | 'x';

interface DragState {
  axis: Axis;
  from: number;
  start: number;
  per: number;
}

const SCROLL_IDLE_HIDE_MS = 800;
const MIN_THUMB_SIZE_PX = 24;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') {
    ref(value);
  } else if (ref) {
    (ref as { current: T | null }).current = value;
  }
}

export function ScrollArea({
  orientation = 'vertical',
  type = 'scroll',
  fade = false,
  maxHeight,
  viewportRef,
  viewportTabIndex,
  onScroll,
  className,
  style,
  children,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby,
  ref,
  ...rest
}: ScrollAreaProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const thumbsRef = useRef<Record<Axis, HTMLDivElement | null>>({ y: null, x: null });
  const idleTimerRef = useRef(0);
  const dragRef = useRef<DragState | null>(null);

  // 仅在是否溢出变化时触发一次重渲染，用于控制默认键盘焦点可达性。
  const [scrolls, setScrolls] = useState(false);

  const wantY = orientation !== 'horizontal';
  const wantX = orientation !== 'vertical';

  // 直接写 DOM 与 CSS 变量更新滑块尺寸、位置和边缘渐隐，流式输出时不触发 React 重渲染。
  const update = useCallback(() => {
    const viewport = viewRef.current;
    const root = rootRef.current;
    if (!viewport || !root) return;

    const computed = getComputedStyle(root);
    const rtl = computed.direction === 'rtl';
    const fadeCap = parseFloat(computed.getPropertyValue('--sa-fade')) || 24;
    const overflow = {
      y: wantY && viewport.scrollHeight - viewport.clientHeight > 1,
      x: wantX && viewport.scrollWidth - viewport.clientWidth > 1,
    };

    for (const axis of ['y', 'x'] as const) {
      root.toggleAttribute(`data-scroll-${axis}`, overflow[axis]);
      const thumb = thumbsRef.current[axis];
      const bar = thumb?.parentElement;
      if (!overflow[axis] || !thumb || !bar) continue;

      const size = axis === 'y' ? viewport.clientHeight : viewport.clientWidth;
      const full = axis === 'y' ? viewport.scrollHeight : viewport.scrollWidth;
      const pos = Math.abs(axis === 'y' ? viewport.scrollTop : viewport.scrollLeft);
      const track = axis === 'y' ? bar.clientHeight : bar.clientWidth;
      const thumbLen = Math.max(Math.min(MIN_THUMB_SIZE_PX, track), Math.round((track * size) / full));
      const maxScroll = full - size;
      const offset = maxScroll > 0 ? ((track - thumbLen) * Math.min(pos, maxScroll)) / maxScroll : 0;

      if (axis === 'y') {
        thumb.style.height = `${thumbLen}px`;
        thumb.style.transform = `translate3d(0, ${offset}px, 0)`;
      } else {
        thumb.style.width = `${thumbLen}px`;
        thumb.style.transform = `translate3d(${rtl ? -offset : offset}px, 0, 0)`;
      }

      const remaining = Math.max(full - size - pos, 0);
      root.style.setProperty(`--sa-${axis}-start`, `${Math.min(pos, fadeCap)}px`);
      root.style.setProperty(`--sa-${axis}-end`, `${Math.min(remaining, fadeCap)}px`);
    }

    if (!overflow.y) {
      root.style.setProperty('--sa-y-start', '0px');
      root.style.setProperty('--sa-y-end', '0px');
    }
    if (!overflow.x) {
      root.style.setProperty('--sa-x-start', '0px');
      root.style.setProperty('--sa-x-end', '0px');
    }

    setScrolls(overflow.x || overflow.y);
  }, [wantX, wantY]);

  useLayoutEffect(() => {
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => update());
    if (viewRef.current) observer.observe(viewRef.current);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [update]);

  useEffect(() => () => window.clearTimeout(idleTimerRef.current), []);

  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    update();
    const root = rootRef.current;
    if (root) {
      root.setAttribute('data-scrolling', '');
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = window.setTimeout(() => {
        root.removeAttribute('data-scrolling');
      }, SCROLL_IDLE_HIDE_MS);
    }
    onScroll?.(event);
  };

  const handleThumbPointerDown = (axis: Axis) => (event: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = viewRef.current;
    const thumb = thumbsRef.current[axis];
    const bar = thumb?.parentElement;
    if (event.button !== 0 || !viewport || !thumb || !bar) return;

    event.preventDefault();
    event.stopPropagation();

    const rect = bar.getBoundingClientRect();
    const scale = axis === 'y' ? rect.height / (bar.offsetHeight || 1) : rect.width / (bar.offsetWidth || 1);
    const track = axis === 'y' ? bar.clientHeight : bar.clientWidth;
    const thumbLen = axis === 'y' ? thumb.offsetHeight : thumb.offsetWidth;
    const scrollRoom = axis === 'y'
      ? viewport.scrollHeight - viewport.clientHeight
      : viewport.scrollWidth - viewport.clientWidth;

    dragRef.current = {
      axis,
      from: axis === 'y' ? event.clientY : event.clientX,
      start: axis === 'y' ? viewport.scrollTop : viewport.scrollLeft,
      per: scrollRoom / Math.max(1, track - thumbLen) / (scale || 1),
    };

    thumb.setPointerCapture(event.pointerId);
    rootRef.current?.setAttribute('data-dragging', '');
  };

  const handleThumbPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const viewport = viewRef.current;
    if (!drag || !viewport) return;

    const delta = ((drag.axis === 'y' ? event.clientY : event.clientX) - drag.from) * drag.per;
    if (drag.axis === 'y') {
      viewport.scrollTop = drag.start + delta;
    } else {
      viewport.scrollLeft = drag.start + delta;
    }
  };

  const handleThumbPointerUp = () => {
    dragRef.current = null;
    rootRef.current?.removeAttribute('data-dragging');
  };

  // 点击轨道空白处按视口高度 90% 翻页，模拟系统原生滚动条行为。
  const handleTrackPointerDown = (axis: Axis) => (event: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = viewRef.current;
    const thumb = thumbsRef.current[axis];
    if (event.button !== 0 || !viewport || !thumb || event.target === thumb) return;

    event.preventDefault();
    const thumbRect = thumb.getBoundingClientRect();
    const rtl = axis === 'x' && getComputedStyle(viewport).direction === 'rtl';
    const before = axis === 'y'
      ? event.clientY < thumbRect.top
      : rtl
        ? event.clientX > thumbRect.right
        : event.clientX < thumbRect.left;
    const step = (axis === 'y' ? viewport.clientHeight : viewport.clientWidth) * 0.9 * (before ? -1 : 1);
    const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    viewport.scrollBy({
      [axis === 'y' ? 'top' : 'left']: step * (rtl ? -1 : 1),
      behavior: smooth ? 'smooth' : 'auto',
    });
  };

  const setViewport = useCallback((el: HTMLDivElement | null) => {
    viewRef.current = el;
    assignRef(viewportRef, el);
  }, [viewportRef]);

  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el;
    assignRef(ref, el);
  }, [ref]);

  const renderBar = (axis: Axis) => (
    <div
      className="scroll-area-bar"
      data-axis={axis}
      aria-hidden="true"
      onPointerDown={handleTrackPointerDown(axis)}
    >
      <div
        className="scroll-area-thumb"
        ref={(el) => {
          thumbsRef.current[axis] = el;
        }}
        onPointerDown={handleThumbPointerDown(axis)}
        onPointerMove={handleThumbPointerMove}
        onPointerUp={handleThumbPointerUp}
        onPointerCancel={handleThumbPointerUp}
        onLostPointerCapture={handleThumbPointerUp}
      />
    </div>
  );

  return (
    <div
      ref={setRoot}
      className={['scroll-area', className].filter(Boolean).join(' ')}
      data-orientation={orientation}
      data-type={type}
      data-fade={fade ? '' : undefined}
      style={maxHeight != null ? ({ maxHeight, ...style } as CSSProperties) : style}
      {...rest}
    >
      <div
        ref={setViewport}
        className="scroll-area-viewport"
        tabIndex={viewportTabIndex ?? (scrolls ? 0 : undefined)}
        role={ariaLabel || ariaLabelledby ? 'region' : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledby}
        onScroll={handleScroll}
      >
        <div ref={contentRef} className="scroll-area-content">
          {children}
        </div>
      </div>
      {wantY && renderBar('y')}
      {wantX && renderBar('x')}
    </div>
  );
}
