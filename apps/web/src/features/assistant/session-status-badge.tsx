import type { WorkspaceSession } from '@multivac/contracts';
import { Circle, LoaderCircle } from 'lucide-react';
import { useNavigationSessionStatus } from './assistant-session.js';
import { useSessionReadCursor } from './session-read.js';

/** 导航里的轻量图标：转动表示处理中，实心点表示未查看；已查看不占视觉空间。 */
export function SessionStatusBadge({ session, id }: { session: WorkspaceSession; id?: string }) {
  const readCursor = useSessionReadCursor(session.sessionId);
  const status = useNavigationSessionStatus(session, readCursor);
  if (!status || status.kind === 'viewed') return <span id={id} hidden>{status ? `会话状态：${status.label}` : ''}</span>;
  const Icon = status.kind === 'processing' ? LoaderCircle : Circle;
  return <span id={id} className={`session-status-badge ${status.kind}`} data-status={status.kind} role="img" aria-label={`会话状态：${status.label}`} title={`${status.label} · ${status.detail}`}>
    <Icon aria-hidden="true" />
  </span>;
}
