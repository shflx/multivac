import { useEffect, useRef } from 'react';
import type { Direction } from './navigation-history.js';
import type { ShortcutKeyInput } from './shell-shortcuts.js';

export function historyKey(event: ShortcutKeyInput, mac: boolean): Direction | null {
  if (event.ctrlKey || event.shiftKey || event.metaKey !== mac || event.altKey === mac) return null;
  return event.key === (mac ? '[' : 'ArrowLeft') ? -1 : event.key === (mac ? ']' : 'ArrowRight') ? 1 : null;
}

/** 跟手累计达到该横向距离（px）才显示提示，达到触发距离即导航。 */
const HINT_DISTANCE = 28;
const TRIGGER_DISTANCE = 96;
/** 未触发的跟手序列静默超过该时长（ms）即视为结束。 */
const TRACK_IDLE = 240;
/** 触发后横向事件静默超过该时长（ms），惯性必然已结束。 */
const SETTLE_IDLE = 560;
/** 反向幅度超过该值（px）才算明确反向，过滤惯性末端的微小回摆。 */
const REVERSE_MIN = 4;
/** 幅度回落到峰值的该比例以下，才认为惯性已在衰减。 */
const DECAYED_RATIO = 0.6;
/** 衰减后幅度回升到最低点的 1.5 倍且至少高出 8px，判定为新一次滑动。 */
const RISE_RATIO = 1.5;
const RISE_MIN = 8;
/** 触发后提示保持确认态的时长（ms），之后收起。 */
const GO_HOLD = 200;

/** settle 表示事件仍属已触发手势的惯性：吞掉但不提示、不导航。 */
export type GestureStage = 'ignore' | 'hint' | 'go' | 'settle';

/**
 * Web WheelEvent 不提供触控板的惯性阶段，只能按事件幅度推断：
 * tracking 跟手累计（距离为 0 即空闲），达到触发距离后 go，随后进入 settling 吞掉惯性，
 * 直到明确反向、幅度回升或长时间静默，当前事件再计入新的 tracking。
 */
export class HorizontalGesture {
  private last = -Infinity;
  /** tracking：累计横向距离；blocked 表示本串已让行，静默前不再识别。 */
  private distance = 0;
  private blocked = false;
  /** settling：触发方向（0 表示不在消退中），以及惯性峰值和峰值之后的最低幅度。 */
  private settling = 0;
  private peak = 0;
  private floor = 0;

  /** 跟手进度 0..1，供提示连续变化；让行或消退期间为 0。 */
  get progress() {
    return this.blocked || this.settling ? 0 : Math.min(Math.abs(this.distance) / TRIGGER_DISTANCE, 1);
  }

  /** reserved 只在开启新一串 tracking 时调用，让较重的保留区检查不必逐事件执行。 */
  feed(time: number, x: number, y: number, reserved: () => boolean): GestureStage {
    const horizontal = x !== 0 && Math.abs(x) >= Math.abs(y) * 2;
    if (this.settling) {
      // 纵向事件不属于横向惯性，交还浏览器，也不计入静默判断。
      if (!horizontal) return 'ignore';
      const gap = time - this.last;
      this.last = time;
      if (!this.released(gap, x)) return 'settle';
      this.settling = 0;
      this.distance = 0;
      this.blocked = false;
    } else {
      if (time - this.last > TRACK_IDLE) {
        this.distance = 0;
        this.blocked = false;
      }
      this.last = time;
    }
    if (this.blocked) return 'ignore';
    if (!horizontal || x * this.distance < 0 || !this.distance && reserved()) {
      this.blocked = true;
      return 'ignore';
    }
    this.distance += x;
    if (Math.abs(this.distance) >= TRIGGER_DISTANCE) {
      this.settling = Math.sign(x);
      this.peak = this.floor = Math.abs(x);
      return 'go';
    }
    return Math.abs(this.distance) >= HINT_DISTANCE ? 'hint' : 'ignore';
  }

  /** 判断 settling 中的横向事件是否开启新手势；否则更新惯性包络。 */
  private released(gap: number, x: number) {
    const size = Math.abs(x);
    if (gap > SETTLE_IDLE || x * this.settling < 0 && size > REVERSE_MIN) return true;
    if (this.floor <= this.peak * DECAYED_RATIO && size >= this.floor * RISE_RATIO && size >= this.floor + RISE_MIN) return true;
    // 尚未衰减时幅度继续增大，仍是同一次滑动的手指加速，抬高峰值。
    if (size >= this.peak) this.peak = this.floor = size;
    else this.floor = Math.min(this.floor, size);
    return false;
  }
}

const keyboardOwners = '.xterm, .terminal-view, .cm-editor, .monaco-editor';

function scrollOwnsGesture(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(`${keyboardOwners}, input, textarea, select, [contenteditable], pre, code, .markdown-code-block, .markdown-table, table, [role="grid"], [role="table"], .reading-pdf-container, embed, object, iframe`)) return true;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

type EdgeState = 'idle' | 'track' | 'go';

/** 返回边缘提示元素的 ref；提示状态经 rAF 直接写入 DOM，滚动事件不触发 React 渲染。 */
export function useHistoryInput(enabled: boolean, mac: boolean, available: (step: Direction) => boolean, move: (step: Direction) => void) {
  const edge = useRef<HTMLSpanElement>(null);
  const actions = useRef({ available, move });
  actions.current = { available, move };
  useEffect(() => {
    if (!enabled) return;
    const gesture = new HorizontalGesture();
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
      clearTimeout(timer);
      // 跟手中静默即视为取消，确认态短暂停留后收起。
      if (state !== 'idle') timer = window.setTimeout(() => show('idle'), state === 'go' ? GO_HOLD : TRACK_IDLE);
      Object.assign(next, { state, step, progress });
      frame ||= requestAnimationFrame(paint);
    }
    const modal = () => [...document.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="menu"]')].some(node => node.checkVisibility());
    function key(event: KeyboardEvent) {
      const step = historyKey(event, mac);
      if (!step || event.defaultPrevented || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest(keyboardOwners)) return;
      event.preventDefault();
      if (!event.repeat && !modal()) actions.current.move(step);
    }
    function side(event: MouseEvent) {
      if (event.button !== 3 && event.button !== 4 || event.defaultPrevented) return;
      event.preventDefault();
      if (event.type === 'mousedown' && !modal()) actions.current.move(event.button === 3 ? -1 : 1);
    }
    function wheel(event: WheelEvent) {
      const step = event.deltaX < 0 ? -1 : 1;
      const stage = gesture.feed(event.timeStamp, event.deltaX, event.deltaY, () => event.defaultPrevented || event.deltaMode !== 0
        || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey
        || modal() || !actions.current.available(step) || scrollOwnsGesture(event.target));
      if (stage !== 'ignore') event.preventDefault();
      if (stage === 'settle') return;
      if (stage === 'go') {
        show('go', step, 1);
        actions.current.move(step);
        return;
      }
      const progress = gesture.progress;
      if (progress) show('track', step, progress);
      else show('idle');
    }
    window.addEventListener('keydown', key, true);
    window.addEventListener('mousedown', side, true);
    window.addEventListener('mouseup', side, true);
    window.addEventListener('auxclick', side, true);
    if (mac) window.addEventListener('wheel', wheel, { passive: false });
    return () => {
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
