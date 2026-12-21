import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

interface DragOptions {
  snapshot: string | null;
  keys: readonly (string | null)[];
  titleOf(key: string): string;
  onStart(): void;
  activate(key: string): void;
  drop(key: string, index: number): void;
  canDrop(key: string, index: number): boolean;
}

/** 栏头与侧栏共享一次指针手势。预览只改变 DOM 标记，不更新现场或重绘面板。 */
export function useColumnDrag({ snapshot, keys, titleOf, onStart, activate, drop, canDrop }: DragOptions) {
  const main = useRef<HTMLDivElement>(null);
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), [snapshot]);

  function start(event: ReactPointerEvent, railKey?: string) {
    if (!snapshot || cancel.current || !event.isPrimary || event.pointerType === 'touch' || event.button !== 0) return;
    const grid = main.current?.querySelector<HTMLElement>('.workspace-panels.parallel');
    if (!grid || !(event.target instanceof Element)) return;
    const header = event.target.closest('.conversation-header');
    if (!railKey && (!header || event.target.closest('button, a, input, textarea, select, [role="menu"], [role="dialog"], [contenteditable]'))) return;
    const slots = Array.from(grid.querySelectorAll<HTMLElement>(':scope > .workspace-slot'));
    const key = railKey ?? keys[slots.findIndex(slot => slot.contains(header))];
    if (!key) return;
    // 在面板捕获激活之前拦下，短按到松手才选中，取消拖动不改变当前会话。
    if (!railKey) {
      event.preventDefault();
      event.stopPropagation();
    }
    const { clientX, clientY, pointerId } = event;
    const from = keys.indexOf(key);
    const source = slots[from];
    const allowed = slots.map((_, index) => canDrop(key, index));
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let ghost: HTMLElement | null = null;
    let frame = 0;
    let x = clientX;
    let y = clientY;
    let target = -1;

    const hitTest = () => {
      const hit = document.elementFromPoint(x, y);
      return slots.findIndex((slot, index) => allowed[index] && slot.contains(hit));
    };

    const preview = () => {
      if (!ghost) return;
      const bounds = grid.getBoundingClientRect();
      if (x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom) {
        if (x < bounds.left + 36) grid.scrollLeft -= 14;
        else if (x > bounds.right - 36) grid.scrollLeft += 14;
      }
      const index = hitTest();
      if (target !== index) {
        const previous = slots[target];
        if (previous) delete previous.dataset.dropNote;
        target = index;
        const slot = slots[index];
        if (slot) slot.dataset.dropNote = `放到第 ${index + 1} 栏`;
        const displaced = keys[index];
        if (source) source.dataset.dropNote = displaced ? `「${titleOf(displaced)}」将换到这里` : '原位置';
        ghost.textContent = `${titleOf(key)} · ${slot ? `${source ? '交换到' : '放到'}第 ${index + 1} 栏` : '松开即取消'}`;
      }
      ghost.style.left = `${Math.min(x + 14, innerWidth - 254)}px`;
      ghost.style.top = `${Math.min(y + 14, innerHeight - 60)}px`;
      frame = requestAnimationFrame(preview);
    };

    const finish = () => {
      controller.abort();
      cancelAnimationFrame(frame);
      ghost?.remove();
      for (const slot of slots) delete slot.dataset.dropNote;
      source?.classList.remove('column-source');
      grid.classList.remove('column-dragging');
      cancel.current = null;
    };
    cancel.current = finish;
    window.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return;
      x = move.clientX;
      y = move.clientY;
      if (ghost || Math.hypot(x - clientX, y - clientY) <= 4) return;
      // 捕获在稳定的网格上，避免跨 iframe 丢事件或松手触发侧栏按钮。
      grid.setPointerCapture(pointerId);
      onStart();
      grid.classList.add('column-dragging');
      source?.classList.add('column-source');
      if (source) source.dataset.dropNote = '原位置';
      ghost = document.createElement('div');
      ghost.className = 'column-ghost';
      ghost.textContent = `${titleOf(key)} · 松开即取消`;
      document.body.append(ghost);
      preview();
    }, options);
    window.addEventListener('pointerup', up => {
      if (up.pointerId !== pointerId) return;
      x = up.clientX;
      y = up.clientY;
      const index = hitTest();
      finish();
      if (ghost && index >= 0) drop(key, index);
      else if (!ghost && !railKey) activate(key);
    }, options);
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish();
    }, options);
    window.addEventListener('blur', finish, { signal: controller.signal });
    window.addEventListener('pointercancel', finish, options);
    grid.addEventListener('lostpointercapture', finish, options);
  }
  return { main, start, cancel: () => cancel.current?.() };
}
