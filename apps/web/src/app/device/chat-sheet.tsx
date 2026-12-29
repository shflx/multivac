import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { focusableWithin, wrapFocusIndex } from '../../components/focus-trap.js';

/** 底部弹层：打开时收起键盘，焦点留在层内，关闭后回到打开它的按钮。 */
export function ChatSheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    if (opener instanceof HTMLElement) opener.blur();
    panel.current?.focus({ preventScroll: true });
    return () => {
      // 从输入框打开时不还焦点，否则键盘会再次弹出。
      if (opener instanceof HTMLButtonElement) opener.focus({ preventScroll: true });
    };
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab' || !panel.current) return;

    const items = focusableWithin(panel.current);
    const next = wrapFocusIndex(items.length, items.findIndex(item => item === document.activeElement), event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  }

  return createPortal(
    <div className="device-chat-sheet-layer" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panel} className="device-chat-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId}
        tabIndex={-1} onKeyDown={onKeyDown}>
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="device-chat-icon" aria-label="关闭" onClick={onClose}><X aria-hidden="true" /></button>
        </header>
        <div className="device-chat-sheet-body">{children}</div>
      </section>
    </div>, document.body);
}
