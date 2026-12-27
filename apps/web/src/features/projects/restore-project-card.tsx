import { ArchiveRestore } from 'lucide-react';
import { useState } from 'react';
import type { DeletedProject, RestoreProject, RestoreProjectResponse } from '@multivac/contracts';
import { ConfirmCard } from '../../components/confirm-card.js';
import { newCommandId } from '../../data/command-id.js';
import { restoreProject } from '../../data/project-lifecycle-api.js';
import { UnknownOutcome } from './delete-project-card.js';
import { settleLifecycle } from './project-deletion.js';

type CardState =
  | { status: 'ready'; error: string }
  | { status: 'submitting' }
  | { status: 'unknown'; request: RestoreProject };

/** 恢复项目的确认卡：恢复会重新授予目录读写范围，删除时停下的内容不会自动接着运行。 */
export function RestoreProjectCard({ project, onRestored, onClose, fallbackFocus }: {
  project: DeletedProject;
  onRestored: (response: RestoreProjectResponse) => void;
  onClose: (uncertain: boolean) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [state, setState] = useState<CardState>({ status: 'ready', error: '' });
  const unknown = state.status === 'unknown';

  async function submit(request: RestoreProject): Promise<void> {
    setState({ status: 'submitting' });
    const outcome = await settleLifecycle(restoreProject(project.projectId, request));
    if (outcome.status === 'done') return onRestored(outcome.value);
    setState(outcome.status === 'unknown' ? { status: 'unknown', request } : { status: 'ready', error: outcome.message });
  }

  return (
    <ConfirmCard
      title={`恢复项目「${project.name}」`}
      description="恢复后，项目内的工作会话可以重新读取、编辑和写入以下目录。"
      details={[
        ...project.directories.map((directory) => <code key={directory.path}>{directory.path}</code>),
        '会话仍在归档中，需要逐个恢复。',
        '已取消的任务不会还原，文件授权需要重新确认。',
        '定时安排仍是暂停状态，需要手动启用。',
      ]}
      icon={ArchiveRestore}
      wide
      confirmLabel={unknown ? '重试并核对结果' : '恢复项目'}
      cancelLabel={unknown ? '关闭' : '取消'}
      busy={state.status === 'submitting'}
      error={state.status === 'ready' ? state.error : ''}
      onConfirm={() => void submit(unknown ? state.request : { commandId: newCommandId() })}
      onCancel={() => onClose(unknown)}
      fallbackFocus={fallbackFocus}
    >
      {unknown && <UnknownOutcome action="恢复" />}
    </ConfirmCard>
  );
}
