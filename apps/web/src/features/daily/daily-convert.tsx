import { useEffect, useRef, useState } from 'react';
import type { DailyConvert, DailyDraft, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { useTasks } from '../tasks/tasks-provider.js';
import { convertDailyItem } from './daily-api.js';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { ProjectSelect } from './daily-tags.js';
import type { DailyProject } from './daily-view.js';

/** 转任务对话框。item 可以是已有事项，也可以是还没保存的录入草稿；草稿在确认前不写入任何内容。 */
export function ConvertPanel({ item, projects, onClose, onConverted, onOpenTask }: {
  item: DailyItem | DailyDraft; projects: readonly DailyProject[]; onClose: () => void; onConverted: (started: boolean) => void; onOpenTask: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const command = useRef<DailyConvert | null>(null);
  const { store } = useTasks();
  const [projectId, setProjectId] = useState(projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const [title, setTitle] = useState(item.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  const quote = item.source?.quote;
  const canCreate = !!projectId && !!title.trim() && !busy && !createdTaskId;
  const close = createdTaskId ? () => onConverted(false) : onClose;

  async function create(start: boolean) {
    if (!canCreate || !projectId || (start && !store)) return;
    const previous = command.current;
    const next: DailyConvert = previous?.projectId === projectId && previous.title === title.trim() ? previous
      : { commandId: newCommandId(), title: title.trim(), projectId,
        ...('id' in item ? { kind: 'convert', id: item.id, revision: item.revision } : { kind: 'createWithTask', draft: { ...item, projectId } }) };
    command.current = next;
    setBusy(true);
    setError('');
    let taskId: string | null = null;
    try {
      const receipt = await convertDailyItem(next);
      const converted = receipt.items[0];
      taskId = receipt.createdTaskId;
      if (start && store) {
        const { task, attachments } = await store.detail(taskId);
        // 转换先复制图片，启动时固定已登记的附件。缺失的原图需要在任务里补齐。
        if (converted?.images?.some(image => !attachments?.some(attachment => attachment.sha256 === image.id))) {
          throw new Error('图片附件未全部转入。请在任务中补齐后启动。');
        }
        await store.control(task, 'start');
      }
      onConverted(start);
      if (start) onOpenTask(taskId);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '结果待核对。';
      if (taskId) {
        setCreatedTaskId(taskId);
        setError(`任务已创建，启动未确认。${message}`);
      } else setError(message);
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="daily-dialog daily-convert" aria-labelledby="daily-convert-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(false); }}>
      <header><h2 id="daily-convert-title">转成任务</h2></header>
      <div className="daily-convert-fields">
        <fieldset disabled={busy || !!createdTaskId}>
          <div className="daily-select-field"><span>项目</span><ProjectSelect projects={projects} value={projectId} onChange={setProjectId} empty="选择项目" disabled={!!item.projectId || busy || !!createdTaskId} /></div>
          <label>标题<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} required /></label>
        </fieldset>
        <div>说明<div className="daily-convert-description">{item.title}{quote && quote !== item.title && `\n\n原话：${quote}`}</div></div>
        {!!item.images?.length && <div className="daily-convert-images">
          <span>附带图片（将同步带入任务）</span>
          <DailyItemImages images={item.images} portalRoot={dialog.current} />
        </div>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        {createdTaskId ? <>
          <button type="button" onClick={close}>关闭</button>
          <button type="button" className="daily-primary" onClick={() => { onConverted(true); onOpenTask(createdTaskId); }}>查看任务</button>
        </> : <>
          <button type="button" disabled={busy} onClick={close}>取消</button>
          <button type="submit" disabled={!canCreate}>创建任务</button>
          <button type="button" className="daily-primary" disabled={!canCreate || !store} onClick={() => void create(true)}>创建并启动</button>
        </>}
      </footer>
    </form>
  </dialog>;
}
