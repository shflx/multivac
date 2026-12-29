import { useEffect, useRef } from 'react';
import { isHistoryLayer, topHistoryLayer } from './history-layers.js';
import type { Direction } from './navigation-history.js';
import type { ShortcutKeyInput } from './shell-shortcuts.js';

export function historyKey(event: ShortcutKeyInput, mac: boolean): Direction | null {
  if (event.ctrlKey || event.shiftKey || event.metaKey !== mac || event.altKey === mac) return null;
  return event.key === (mac ? '[' : 'ArrowLeft') ? -1 : event.key === (mac ? ']' : 'ArrowRight') ? 1 : null;
}

const AXIS_DISTANCE = 16; // 累积到此像素数再锁定方向，容忍起手抖动。
const TRIGGER_DISTANCE = 96; // 抬手时横向净位移达到此像素数才导航。
const BROWSER_IDLE = 180; // 仅无原生结束信号时，以静默毫秒数判断抬手。

declare global {
  interface Window {
    onHistoryScrollPhase?: (listener: (phase: 'begin' | 'end') => void) => () => void;
  }
}

/** 一次触摸只判轴一次；手指位移可回退，惯性只标记松手，不贡献位移。 */
export class HorizontalGesture {
  private open = false;
  private axis: 'idle' | 'undecided' | 'horizontal' | 'blocked' = 'idle';
  private x = 0;
  private y = 0;

  constructor(private readonly nativeEnd = true) {}

  get step(): Direction { return this.x < 0 ? -1 : 1; }
  get progress() { return this.axis === 'horizontal' ? Math.min(Math.abs(this.x) / TRIGGER_DISTANCE, 1) : 0; }

  feed(x: number, y: number, momentum: boolean | undefined, reserved: () => boolean): Direction | null {
    // 无阶段信息时无法区分新手势与惯性尾段，交还浏览器。
    if (momentum === undefined) return null;
    if (momentum) {
      // 惯性可能先于原生结束信号到达；空闲时的尾帧不能关闭下一笔。
      if (this.axis === 'idle') return null;
      return this.finish();
    }
    if (this.axis === 'idle') this.axis = reserved() ? 'blocked' : 'undecided';
    if (this.axis === 'blocked') return null;
    this.x += x;
    this.y += Math.abs(y);
    if (this.axis === 'undecided' && Math.max(Math.abs(this.x), this.y) >= AXIS_DISTANCE) {
      this.axis = Math.abs(this.x) >= 2 * this.y ? 'horizontal' : 'blocked';
    }
    return null;
  }

  begin() {
    // Begin 可能晚于首个 wheel，不能清空已累计的位移。
    this.open = true;
  }

  end(): Direction | null {
    // 上一笔的 End 可能晚于下一笔的 wheel，但一定早于下一笔的 Begin。
    if (this.nativeEnd && !this.open) return null;
    return this.finish();
  }

  cancel() {
    this.open = false;
    this.axis = 'idle';
    this.x = this.y = 0;
  }

  private finish(): Direction | null {
    const step = this.progress === 1 ? this.step : null;
    this.cancel();
    return step;
  }
}

type Move = (step: Direction) => Promise<boolean>;

/** 只串行回放手势；前次失败或被主动访问取代时，丢弃依赖它的后续回放。 */
export function serialSwipes(move: Move): Move {
  let tail: Promise<boolean> | undefined;
  return async step => {
    const current = tail ? tail.then(arrived => arrived && move(step)) : move(step);
    tail = current;
    try { return await current; }
    finally { if (tail === current) tail = undefined; }
  };
}

const keyboardOwners = '.xterm, .terminal-view, .cm-editor, .monaco-editor';

function scrollOwnsGesture(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(`${keyboardOwners}, select, .wb-page, .reading-pdf-container, embed, object, iframe`)) return true;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && (node instanceof HTMLInputElement || /auto|scroll/.test(getComputedStyle(node).overflowX))) return true;
  }
  return false;
}

type EdgeState = 'idle' | 'track' | 'go';

/** 返回边缘提示元素的 ref；提示状态经 rAF 直接写入 DOM，滚动事件不触发 React 渲染。 */
export function useHistoryInput(enabled: boolean, mac: boolean, available: (step: Direction) => boolean, move: Move) {
  const edge = useRef<HTMLSpanElement>(null);
  const actions = useRef({ available, move });
  actions.current = { available, move };
  useEffect(() => {
    if (!enabled) return;
    const subscribe = mac && window.onHistoryScrollPhase;
    const gesture = new HorizontalGesture(!!subscribe);
    let timer = 0;
    let frame = 0;
    const next: { state: EdgeState; step: Direction; progress: number } = { state: 'idle', step: -1, progress: 0 };
    // 每帧最多写一次 data-state / data-direction / --history-progress，动画交给 CSS。
    function paint() {
      frame = 0;
      const node = edge.current;
      if (!node) return;
      node.dataset.state = next.state;
      node.dataset.direction = next.step < 0 ? 'back' : 'forward';
      node.style.setProperty('--history-progress', next.progress.toFixed(3));
    }
    function show(state: EdgeState, step = next.step, progress = 0) {
      if (state === 'idle' && next.state === 'idle') return;
      Object.assign(next, { state, step, progress });
      frame ||= requestAnimationFrame(paint);
    }
    // 只读视图也是对话框，但它自带返回，不算阻断导航的弹层；其上的菜单、弹窗仍然阻断。
    const modal = () => [...document.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="menu"]')]
      .some(node => !isHistoryLayer(node) && node.checkVisibility());
    // 有只读视图时只能后退，前进不越过它切换底层页面。
    const reachable = (step: Direction) => topHistoryLayer() ? step < 0 : actions.current.available(step);
    async function go(step: Direction) {
      const layer = topHistoryLayer();
      if (!layer) return actions.current.move(step);
      if (step > 0) return false;
      layer.close();
      return true;
    }
    function key(event: KeyboardEvent) {
      const step = historyKey(event, mac);
      if (!step || event.defaultPrevented || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest(keyboardOwners)) return;
      event.preventDefault();
      if (!event.repeat && !modal()) void go(step);
    }
    function side(event: MouseEvent) {
      if (event.button !== 3 && event.button !== 4 || event.defaultPrevented) return;
      event.preventDefault();
      if (event.type === 'mousedown' && !modal()) void go(event.button === 3 ? -1 : 1);
    }
    let active = true;
    const swipe = serialSwipes(async step => active && !modal() && go(step));
    function update(released: Direction | null) {
      const { step, progress } = gesture;
      if (progress && reachable(step)) show(progress === 1 ? 'go' : 'track', step, progress);
      else show('idle');
      if (released && reachable(released)) void swipe(released);
    }
    const end = () => update(gesture.end());
    const unsubscribe = subscribe && subscribe(phase => phase === 'begin' ? gesture.begin() : end());
    function wheel(event: WheelEvent) {
      const momentum = 'momentum' in event && typeof event.momentum === 'boolean' ? event.momentum : undefined;
      clearTimeout(timer);
      if (event.defaultPrevented) {
        gesture.cancel();
        show('idle');
        return;
      }
      if (!unsubscribe && momentum === false) timer = window.setTimeout(end, BROWSER_IDLE);
      update(gesture.feed(event.deltaX, event.deltaY, momentum, () => event.deltaMode !== 0
        || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey || modal() || scrollOwnsGesture(event.target)));
    }
    window.addEventListener('keydown', key, true);
    window.addEventListener('mousedown', side, true);
    window.addEventListener('mouseup', side, true);
    window.addEventListener('auxclick', side, true);
    // preventDefault 会让 Chromium 不再发送 gestureScrollEnd；根元素已禁用横向越界滚动。
    if (mac) window.addEventListener('wheel', wheel, { passive: true });
    return () => {
      active = false;
      if (unsubscribe) unsubscribe();
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      edge.current?.removeAttribute('data-state');
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('mousedown', side, true);
      window.removeEventListener('mouseup', side, true);
      window.removeEventListener('auxclick', side, true);
      window.removeEventListener('wheel', wheel);
    };
  }, [enabled, mac]);
  return edge;
}
