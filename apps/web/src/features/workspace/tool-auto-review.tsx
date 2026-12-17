import { useId, useState } from 'react';
import { CircleAlert, LoaderCircle, ScanEye } from 'lucide-react';
import type { WorkspaceSession } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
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
 * 会话标题栏里的轻量图标标识：开启时出现，关闭时不占位。
 * 悬停使用原生提示，与标题栏其余图标保持一致；未配置审核模型时以警示色提示并可直接前往偏好配置。
 */
export function ToolReviewStatus({ session, modelConfigured }: { session: WorkspaceSession | null; modelConfigured: ToolReviewModelState }) {
  const openPage = usePageOpener();
  if (!editableToolReview(session) || !session.toolAutoReview.enabled) return null;

  const missingModel = modelConfigured === false;
  if (missingModel) {
    const tip = '已开启工具自动审核，但尚未配置审核模型';
    return openPage ? (
      <Tooltip content={`${tip}，点击前往偏好配置`}>
        <button
          type="button"
          className="tool-review-status attention"
          aria-label={`${tip}，前往偏好配置`}
          onClick={() => openPage('preferences')}
        >
          <CircleAlert aria-hidden="true" />
        </button>
      </Tooltip>
    ) : (
      <span className="tool-review-status attention" title={tip} aria-label={tip}>
        <CircleAlert aria-hidden="true" />
      </span>
    );
  }

  return (
    <span
      className="tool-review-status"
      title="已开启工具自动审核"
      aria-label="已开启工具自动审核"
    >
      <ScanEye aria-hidden="true" />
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
