import { Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import type { DeleteProject, DeleteProjectResponse, Project, ProjectDeletionBlocker, ProjectDeletionPreview } from '@multivac/contracts';
import { ConfirmCard } from '../../components/confirm-card.js';
import { newCommandId } from '../../data/command-id.js';
import { deleteProject, previewProjectDeletion } from '../../data/project-lifecycle-api.js';
import { deletionImpact, groupBlockers, settleLifecycle } from './project-deletion.js';

type CardState =
  | { status: 'ready'; error: string }
  | { status: 'checking' }
  | { status: 'submitting' }
  /** 没有收到结果：保留原请求，只能原样重试。 */
  | { status: 'unknown'; request: DeleteProject };

interface DeleteProjectCardProps {
  project: Project;
  initialPreview: ProjectDeletionPreview;
  /** 返回打开阻塞对象的操作；没有对应页面时为 null。 */
  openBlocker: (blocker: ProjectDeletionBlocker) => (() => void) | null;
  onDeleted: (response: DeleteProjectResponse) => void;
  /** uncertain 为 true 时，最后一次提交仍没有结果。 */
  onClose: (uncertain: boolean) => void;
  fallbackFocus: () => HTMLElement | null;
}

/** 删除项目的确认卡：有阻塞时只列出要先处理的对象，没有阻塞时输入完整项目名才能提交。 */
export function DeleteProjectCard({ project, initialPreview, openBlocker, onDeleted, onClose, fallbackFocus }: DeleteProjectCardProps) {
  const [preview, setPreview] = useState(initialPreview);
  const [name, setName] = useState('');
  const [state, setState] = useState<CardState>({ status: 'ready', error: '' });
  const inputId = useId();
  const unknown = state.status === 'unknown';
  const busy = state.status === 'checking' || state.status === 'submitting';
  const error = state.status === 'ready' ? state.error : '';

  async function recheck(): Promise<void> {
    setState({ status: 'checking' });
    try {
      setPreview(await previewProjectDeletion(project.projectId));
      setState({ status: 'ready', error: '' });
    } catch (cause) {
      setState({ status: 'ready', error: cause instanceof Error ? cause.message : '重新检查失败，请重试。' });
    }
  }

  async function submit(request: DeleteProject): Promise<void> {
    setState({ status: 'submitting' });
    const outcome = await settleLifecycle(deleteProject(project.projectId, request));
    if (outcome.status === 'done') return onDeleted(outcome.value);
    if (outcome.status === 'unknown') return setState({ status: 'unknown', request });

    if (outcome.preview) {
      setPreview(outcome.preview);
      setName('');
    }
    setState({ status: 'ready', error: outcome.preview ? '情况有变化，请重新核对。' : outcome.message });
  }

  if (preview.blockers.length > 0) {
    return (
      <ConfirmCard
        title={`暂时不能删除「${preview.name}」`}
        description="以下对象还在运行或等待处理，请先停止或处理完，再重新检查。"
        icon={Trash2}
        wide
        confirmLabel="重新检查"
        cancelLabel="关闭"
        busy={busy}
        error={error}
        onConfirm={() => void recheck()}
        onCancel={() => onClose(false)}
        fallbackFocus={fallbackFocus}
      >
        <div className="project-blockers">
          {groupBlockers(preview.blockers).map((group) => (
            <section key={group.kind} aria-label={group.label}>
              <h3>{group.label}</h3>
              <ul>
                {group.items.map((blocker) => {
                  const open = openBlocker(blocker);
                  return (
                    <li key={blocker.id}>
                      <span><strong>{blocker.title}</strong><small>{blocker.reason}</small></span>
                      {open && <button type="button" className="inline-link" disabled={busy} aria-label={`查看${group.label}「${blocker.title}」`} onClick={open}>查看</button>}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </ConfirmCard>
    );
  }

  return (
    <ConfirmCard
      title={`删除项目「${preview.name}」`}
      description="项目会从工作区和各处列表中移除。"
      details={deletionImpact(preview)}
      icon={Trash2}
      tone="danger"
      wide
      confirmLabel={unknown ? '重试并核对结果' : '删除项目'}
      cancelLabel={unknown ? '关闭' : '取消'}
      confirmDisabled={!unknown && name !== preview.name}
      busy={busy}
      error={error}
      onConfirm={() => void submit(unknown
        ? state.request
        : { commandId: newCommandId(), name, fingerprint: preview.fingerprint })}
      onCancel={() => onClose(unknown)}
      fallbackFocus={fallbackFocus}
    >
      <div className="confirm-card-field">
        <label htmlFor={inputId}>输入项目名「{preview.name}」以确认</label>
        <input
          id={inputId}
          value={name}
          readOnly={busy || unknown}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setName(event.target.value);
            setState({ status: 'ready', error: '' });
          }}
        />
      </div>
      {unknown && <UnknownOutcome action="删除" />}
    </ConfirmCard>
  );
}

/** 结果未知的说明：既不说成功也不说失败，重试只是核对同一次操作。 */
export function UnknownOutcome({ action }: { action: '删除' | '恢复' }) {
  return (
    <p className="project-outcome-unknown" role="status">
      没有收到服务端的结果，项目可能已经{action}，也可能没有。重试会核对同一次操作，不会重复执行。
    </p>
  );
}
