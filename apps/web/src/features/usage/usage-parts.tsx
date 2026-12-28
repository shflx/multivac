import type { KeyboardEvent, ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';

export function Metric({ label, amount, note }: { label: string; amount: ReactNode; note?: ReactNode }) {
  return <div className="usage-metric"><span>{label}</span><strong>{amount}</strong>{note && <small>{note}</small>}</div>;
}

export function StatisticsError({ busy = false, onRetry, children }: { busy?: boolean; onRetry?: () => void; children: ReactNode }) {
  return <div className="usage-error" role="alert"><AlertCircle aria-hidden="true" /><span>{children}</span>
    {onRetry && <button type="button" className="secondary-button" disabled={busy} onClick={onRetry}><RefreshCw aria-hidden="true" />重试</button>}</div>;
}

/** 组内方向键移动焦点并返回目标按钮；wrap 决定首尾是否相接。 */
export function moveFocus(event: KeyboardEvent<HTMLElement>, wrap: boolean): HTMLButtonElement | null {
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return null;
  event.preventDefault();
  const last = buttons.length - 1;
  const step = index + (event.key === 'ArrowLeft' ? -1 : 1);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : wrap ? (step + buttons.length) % buttons.length : Math.max(0, Math.min(last, step));
  buttons[next]!.focus();
  return buttons[next]!;
}

/** 分段单选；方向键切换并移动焦点，与点击一致。 */
export function RangeChoice<T extends string | number>({ label, items, value, onChange }: {
  label: string; items: readonly { id: T; label: string }[]; value: T; onChange: (value: T) => void;
}) {
  return <div className="segmented" role="radiogroup" aria-label={label} onKeyDown={event => moveFocus(event, true)?.click()}>
    {items.map(item => <button type="button" key={item.id} role="radio" aria-checked={value === item.id} tabIndex={value === item.id ? 0 : -1}
      className={value === item.id ? 'active' : ''} onClick={() => onChange(item.id)}>{item.label}</button>)}
  </div>;
}
