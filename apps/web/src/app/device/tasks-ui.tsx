import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Settings, X } from 'lucide-react';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { dailyProjects } from '../../features/daily/daily-api.js';
import type { DailyProject } from '../../features/daily/daily-view.js';
import type { DeviceNav } from './ports.js';
import './tasks.css';

const POLL_MS = 5000;

/** 可见且在线时立即读取并定时对账；恢复连接或切回前台时补读一次。读取自身负责合并并发。 */
export function usePolling(enabled: boolean, read: () => void): void {
  const online = useMobileWritable();
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!enabled || !online) return;
    const run = () => { if (document.visibilityState === 'visible') latest.current(); };
    run();
    const timer = window.setInterval(run, POLL_MS);
    document.addEventListener('visibilitychange', run);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', run); };
  }, [enabled, online]);
}

/** 设备可用的项目名称；每次进入页面或恢复连接时更新，读取失败保留上次结果。 */
export function useProjects(active: boolean): readonly DailyProject[] {
  const online = useMobileWritable();
  const [projects, setProjects] = useState<readonly DailyProject[]>([]);
  useEffect(() => {
    if (!active || !online) return;
    const controller = new AbortController();
    void dailyProjects(controller.signal).then(items => { if (!controller.signal.aborted) setProjects(items); }, () => undefined);
    return () => controller.abort();
  }, [active, online]);
  return projects;
}

/** 一级页面标题；附注为日期或待处理数量。 */
export function RootHead({ title, note, nav, children }: { title: string; note?: ReactNode; nav: DeviceNav; children?: ReactNode }) {
  return <header className="dt-root-head">
    <h1>{title}</h1>
    {note && <span>{note}</span>}
    {children}
    <button type="button" className="dt-icon" aria-label="设置" onClick={() => nav.open({ kind: 'settings' })}><Settings aria-hidden="true" /></button>
  </header>;
}

/** 二级页面顶栏；打开后焦点落在标题，读屏先读到当前位置。 */
export function DetailHead({ title, subtitle, nav }: { title: string; subtitle?: string | undefined; nav: DeviceNav }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <header className="dt-head">
    <button type="button" className="dt-icon" aria-label="返回" onClick={() => nav.back()}><ArrowLeft aria-hidden="true" /></button>
    <div><h1 ref={heading} tabIndex={-1}>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>
  </header>;
}

/** 底部弹层。原生 dialog 提供焦点约束、Esc 与系统返回关闭；处理中不允许关闭。 */
export function Sheet({ title, busy = false, onClose, children, footer }: {
  title: string; busy?: boolean; onClose: () => void; children: ReactNode; footer?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="dt-sheet" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    // 连续两次系统返回会越过 onCancel 直接关闭，这里同步页面状态。
    onClose={event => { if (!event.currentTarget.open) onClose(); }}
    onClick={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="dt-sheet-panel">
      <header>
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="dt-icon" aria-label="关闭" disabled={busy} onClick={onClose}><X aria-hidden="true" /></button>
      </header>
      <div className="dt-sheet-body">{children}</div>
      {footer && <div className="dt-sheet-actions">{footer}</div>}
    </div>
  </dialog>;
}

/** 指向另一个对象的整行入口。 */
export function LinkRow({ icon, label, title, disabled = false, onOpen }: {
  icon: ReactNode; label: string; title: string; disabled?: boolean; onOpen: () => void;
}) {
  return <button type="button" className="dt-row" disabled={disabled} onClick={onOpen}>
    <span className="dt-row-icon" aria-hidden="true">{icon}</span>
    <span className="dt-row-text"><small>{label}</small><strong>{title}</strong></span>
    <ChevronRight className="dt-chevron" aria-hidden="true" />
  </button>;
}

export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return <div className="dt-empty">{icon}<h2>{title}</h2><p>{children}</p>{action}</div>;
}

/** 首次读取时的占位；离线时不会有读取，直接说明原因。 */
export function Skeleton({ label }: { label: string }) {
  const online = useMobileWritable();
  if (!online) return <p className="dt-muted" role="status">未连接，连接后自动读取。</p>;
  return <div className="dt-skeleton" role="status"><span className="dt-sr">{label}</span>{[72, 54, 64, 48].map(width =>
    <div key={width} aria-hidden="true"><i style={{ width: `${width}%` }} /><i /></div>)}</div>;
}

export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="dt-note danger" role="alert"><span>{message}</span><button type="button" className="dt-link" onClick={onRetry}>重试</button></div>;
}

/** 列表时间：一小时内用相对说法，当天用时刻，其余用日期。 */
export function listTime(value: string, now = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日`;
}
