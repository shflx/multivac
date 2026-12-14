import { useId, useState } from 'react';
import { CircleAlert, LoaderCircle, ScanEye } from 'lucide-react';
import type { WorkspaceSession } from '@multivac/contracts';
import { usePageOpener } from '../assistant/object-links.js';
import { useWorkspaceSessions } from './workspace-sessions-provider.js';

/**
 * 工具审核模型是否已配置：偏好尚未读到时为 null，不据此提示“需配置”，避免读取期间闪现。
 * 展示值只用于提示，是否实际审核由服务端在每次申请时按当前设置判定。
 */
export type ToolReviewModelState = boolean | null;

/** 会话可修改工具自动审核：只有普通工作会话带这项设置，已归档的只读。 */
export function editableToolReview(session: WorkspaceSession | null | undefined): session is WorkspaceSession & { toolAutoReview: NonNullable<WorkspaceSession['toolAutoReview']> } {
  return Boolean(session?.toolAutoReview && !session.archivedAt);
}

/**
 * 会话标题下的轻量状态标识：开启时出现，关闭时不占位。
 * 开启但未配置审核模型时写明“需配置模型”，可直接前往偏好配置；不只靠颜色传达。
 */
export function ToolReviewStatus({ session, modelConfigured }: { session: WorkspaceSession | null; modelConfigured: ToolReviewModelState }) {
  const openPage = usePageOpener();
  if (!editableToolReview(session) || !session.toolAutoReview.enabled) return null;
  if (modelConfigured === false) {
    const label = '自动审核 · 需配置模型';
    const title = '已开启工具自动审核，但还没有选择工具审核模型，授权申请仍由你审核。';
    return openPage ? (
      <button type="button" className="tool-review-status attention" title={`${title}点击前往“设置 · 偏好”。`}
        aria-label={`${title}前往偏好配置`} onClick={() => openPage('preferences')}>
        <CircleAlert aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : (
      <span className="tool-review-status attention" title={title}><CircleAlert aria-hidden="true" /><span>{label}</span></span>
    );
  }
  return (
    <span className="tool-review-status" title="已开启工具自动审核：符合条件的授权申请先由审核模型判断，只自动批准单次，其余转交你处理。">
      <ScanEye aria-hidden="true" />
      <span>自动审核</span>
    </span>
  );
}

/**
 * 会话标题栏菜单里的开关项：切换后菜单保持打开，便于看到结果；保存中不可重复提交。
 * 失败时按服务端最新设置呈现并在菜单项下写明原因，不假报成功。
 */
export function ToolReviewMenuItem({ session, modelConfigured }: { session: WorkspaceSession; modelConfigured: ToolReviewModelState }) {
  const { setToolReview } = useWorkspaceSessions();
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'saving' } | { kind: 'error'; message: string }>({ kind: 'idle' });
  const noteId = useId();
  if (!editableToolReview(session)) return null;
  const { enabled, revision } = session.toolAutoReview;
  const saving = state.kind === 'saving';
  const note = state.kind === 'error' ? state.message
    : enabled && modelConfigured === false ? '未配置审核模型，仍由你审核' : '';

  async function toggle(): Promise<void> {
    if (saving) return;
    setState({ kind: 'saving' });
    try {
      await setToolReview(session.sessionId, { revision, enabled: !enabled });
      setState({ kind: 'idle' });
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error && error.message ? error.message : '设置没有保存，请重试。' });
    }
  }

  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={enabled}
      aria-disabled={saving || undefined}
      {...(note ? { 'aria-describedby': noteId } : {})}
      className="session-menu-toggle"
      onClick={() => void toggle()}
    >
      {saving ? <LoaderCircle className="spin" aria-hidden="true" /> : <ScanEye aria-hidden="true" />}
      <span className="session-menu-label">
        工具自动审核
        {note && <small id={noteId} role={state.kind === 'error' ? 'alert' : undefined}>{note}</small>}
      </span>
      <span className="preference-switch" aria-hidden="true"><span /></span>
    </button>
  );
}
