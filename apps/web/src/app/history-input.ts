import { useEffect, useRef, useState } from 'react';
import type { Direction } from './navigation-history.js';
import type { ShortcutKeyInput } from './shell-shortcuts.js';

export function historyKey(event: ShortcutKeyInput, mac: boolean): Direction | null {
  if (event.ctrlKey || event.shiftKey || event.metaKey !== mac || event.altKey === mac) return null;
  return event.key === (mac ? '[' : 'ArrowLeft') ? -1 : event.key === (mac ? ']' : 'ArrowRight') ? 1 : null;
}

/** Web WheelEvent 不提供触控板的惯性阶段，整串事件直到静默都归同一手势。 */
export class HorizontalGesture {
  private last = -Infinity;
  private distance = 0;
  private blocked = false;

  feed(time: number, x: number, y: number, reserved: boolean): 'ignore' | 'hint' | 'go' {
    if (time - this.last > 240) {
      this.distance = 0;
      this.blocked = false;
    }
    this.last = time;
    if (reserved || Math.abs(x) < Math.abs(y) * 2 || x * this.distance < 0) this.blocked = true;
    if (this.blocked || !x) return 'ignore';
    this.distance += x;
    if (Math.abs(this.distance) >= 96) {
      this.blocked = true;
      return 'go';
    }
    return Math.abs(this.distance) >= 28 ? 'hint' : 'ignore';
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

export function useHistoryInput(enabled: boolean, mac: boolean, available: (step: Direction) => boolean, move: (step: Direction) => void) {
  const [hint, setHint] = useState<Direction | null>(null);
  const actions = useRef({ available, move });
  actions.current = { available, move };
  useEffect(() => {
    if (!enabled) return;
    const gesture = new HorizontalGesture();
    let timer: number;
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
      const reserved = event.defaultPrevented || event.deltaMode !== 0 || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey
        || !event.deltaX || modal() || !actions.current.available(step) || scrollOwnsGesture(event.target);
      const stage = gesture.feed(event.timeStamp, event.deltaX, event.deltaY, reserved);
      if (stage !== 'ignore') event.preventDefault();
      clearTimeout(timer);
      setHint(stage === 'hint' ? step : null);
      if (stage === 'hint') timer = window.setTimeout(() => setHint(null), 240);
      if (stage === 'go') actions.current.move(step);
    }
    window.addEventListener('keydown', key, true);
    window.addEventListener('mousedown', side, true);
    window.addEventListener('mouseup', side, true);
    window.addEventListener('auxclick', side, true);
    if (mac) window.addEventListener('wheel', wheel, { passive: false });
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('mousedown', side, true);
      window.removeEventListener('mouseup', side, true);
      window.removeEventListener('auxclick', side, true);
      window.removeEventListener('wheel', wheel);
    };
  }, [enabled, mac]);
  return hint;
}
