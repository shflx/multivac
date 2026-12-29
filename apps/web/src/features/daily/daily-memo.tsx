import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, Plus, Star, X } from 'lucide-react';
import type { DailyCommand, DailyDraft, DailyItem } from '@multivac/contracts';
import { mobileStorage, mobileWritable, useMobileWritable } from '../../data/mobile-runtime.js';
import { memoSchema, openDailyDraft } from '../../data/mobile-daily.js';
import { newCommandId } from '../../data/command-id.js';
import { dailyCommand, DailyConfirmationRequired, DailyConflict } from './daily-api.js';
import { DailyDetailProps } from './daily-detail-props.js';
import { DailyItemImages } from './daily-image-thumbnail.js';
import {
  newChecklistItemId,
  parseMemoContent,
  serializeMemoContent,
  type MemoChecklistItem,
} from './daily-memo-content.js';
import { dailyDraft, memoConflictAction, type DailyProject } from './daily-view.js';

export type MemoPanel = 'memo' | 'saving' | null;

const MAX_MEMO_LENGTH = 10000;

function sameDraft(a: DailyDraft, b: DailyDraft): boolean {
  return a.title === b.title
    && a.date === b.date
    && a.time === b.time
    && a.important === b.important
    && a.projectId === b.projectId
    && a.deadline?.date === b.deadline?.date
    && a.deadline?.time === b.deadline?.time;
}

/** 统一的事项详情弹窗：合并标题/属性编辑、子项清单、自由笔记与删除确认。 */
export function DailyMemo({ item, today, projects, projectNames, saving: submitting, onSaving, onClose, onChange }: {
  item: DailyItem;
  today: string;
  projects: readonly DailyProject[];
  projectNames: readonly DailyProject[];
  saving: boolean;
  onSaving: (saving: boolean) => void;
  onClose: () => void;
  onChange: () => void;
}) {
  // 列表刷新不能推进草稿的基准版本，否则可能覆盖尚未看到的修改。
  const [base, setBase] = useState(item);
  const writable = useMobileWritable();
  const [storage] = useState(mobileStorage);
  const [slot] = useState(() => openDailyDraft(storage, `memo:${item.id}`, String(item.revision), memoSchema));
  const [draft, setDraft] = useState<DailyDraft>(() => slot.value?.draft ?? dailyDraft(item));
  const [initialMemo] = useState(() => parseMemoContent(item.memo));
  // 子项 ID 只在本次挂载内有效，不能和重启后新分配的 ID 冲突。
  const [checklist, setChecklist] = useState<MemoChecklistItem[]>(() => slot.value?.checklist.map(entry => ({ ...entry, id: newChecklistItemId() })) ?? initialMemo.checklist);
  const [newItemText, setNewItemText] = useState(slot.value?.newItemText ?? '');
  const [note, setNote] = useState(slot.value?.note ?? initialMemo.note);
  const [openPopover, setOpenPopover] = useState<'date' | 'time' | 'project' | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmRunningComplete, setConfirmRunningComplete] = useState(false);
  const [serverConflict, setConflict] = useState<DailyItem | null>(null);
  const changed = storage && (slot.conflict || item.revision > base.revision);
  const conflict = changed && (!serverConflict || serverConflict.revision < item.revision) ? item : serverConflict;
  const comparing = !!storage && !!conflict;
  const saving = submitting || comparing;
  const [error, setError] = useState('');

  const dialog = useRef<HTMLDialogElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const pending = useRef<Extract<DailyCommand, { kind: 'memo' | 'edit' }> | null>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const itemInputs = useRef(new Map<string, HTMLInputElement>());
  const titleId = useId();
  const noteId = useId();

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    noteInput.current?.focus();
  }, []);

  const currentChecklist = newItemText.trim()
    ? [...checklist, { id: 'draft', text: newItemText.trim(), done: false }]
    : checklist;
  const serialized = serializeMemoContent(currentChecklist, note);
  const initialSerialized = serializeMemoContent(initialMemo.checklist, initialMemo.note);
  const normalizedDraft: DailyDraft = { ...draft, title: draft.title.trim() };
  const baseDraft = dailyDraft(base);
  const metaDirty = !sameDraft(normalizedDraft, baseDraft);
  const memoDirty = serialized !== initialSerialized;
  const dirty = metaDirty || memoDirty;
  const doneCount = checklist.filter(entry => entry.done).length;
  const totalCount = checklist.length;
  const progress = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  useLayoutEffect(() => {
    if (!storage || comparing || submitting) return;
    slot.save(dirty ? { draft, checklist: checklist.map(({ text, done }) => ({ text, done })), newItemText, note } : null, String(base.revision));
  }, [storage, slot, comparing, submitting, dirty, base.revision, draft, checklist, newItemText, note]);

  function finish() {
    slot.clear();
    onClose();
    onChange();
  }

  function patchDraft(patch: Partial<DailyDraft>) {
    setDraft(current => ({ ...current, ...patch }));
    setError('');
  }

  function addSubItem() {
    const trimmed = newItemText.trim();
    if (!trimmed || saving) return;
    setChecklist(current => [...current, { id: newChecklistItemId(), text: trimmed, done: false }]);
    setNewItemText('');
    setError('');
    requestAnimationFrame(() => addInput.current?.focus());
  }

  function toggleSubItem(id: string) {
    if (saving) return;
    setChecklist(current => current.map(entry => entry.id === id ? { ...entry, done: !entry.done } : entry));
  }

  function updateSubItem(id: string, text: string) {
    setChecklist(current => current.map(entry => entry.id === id ? { ...entry, text } : entry));
  }

  function removeSubItem(id: string, focusPrevious = false) {
    if (saving) return;
    const index = checklist.findIndex(entry => entry.id === id);
    const previousId = index > 0 ? checklist[index - 1]?.id : null;
    setChecklist(current => current.filter(entry => entry.id !== id));
    if (focusPrevious) {
      requestAnimationFrame(() => {
        if (previousId) itemInputs.current.get(previousId)?.focus();
        else addInput.current?.focus();
      });
    }
  }

  async function toggleComplete(confirmRunning = false) {
    if (!mobileWritable() || !slot.current() || saving || inFlight.current) return;
    const target = conflict ?? base;
    inFlight.current = true;
    onSaving(true);
    setError('');
    setConfirmRunningComplete(false);
    try {
      const receipt = await dailyCommand({
        kind: 'complete',
        commandId: newCommandId(),
        id: target.id,
        revision: target.revision,
        completed: !target.completedAt,
        ...(confirmRunning ? { confirmRunning: true } : {}),
      });
      const updated = receipt.items[0];
      if (updated) {
        setBase(updated);
        setConflict(null);
      }
      onChange();
    } catch (failure) {
      if (storage && failure instanceof DailyConflict) {
        setConflict(failure.current);
      } else if (failure instanceof DailyConfirmationRequired) {
        setConfirmRunningComplete(true);
      } else {
        setError(failure instanceof Error ? failure.message : '更新完成状态失败');
      }
    } finally {
      inFlight.current = false;
      onSaving(false);
    }
  }

  async function handleDelete() {
    if (!mobileWritable() || !slot.current() || saving || inFlight.current) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    const target = conflict ?? base;
    inFlight.current = true;
    onSaving(true);
    setError('');
    try {
      await dailyCommand({ kind: 'delete', commandId: newCommandId(), id: target.id, revision: target.revision });
      finish();
    } catch (failure) {
      setConfirmingDelete(false);
      if (storage && failure instanceof DailyConflict) setConflict(failure.current);
      else setError(failure instanceof Error ? failure.message : '删除失败，请重试。');
      onSaving(false);
    } finally {
      inFlight.current = false;
    }
  }

  function closeDetail() {
    if (storage) { onClose(); return; }
    if (conflict) {
      setError('请选择「采用最新」或「用我的覆盖」，也可点「取消」放弃修改。');
      return;
    }
    // 上次请求可能已写入，即使改回原文也要确认保存。
    if (dirty || pending.current) void save();
    else onClose();
  }

  async function save() {
    if (!mobileWritable() || !slot.current() || saving || inFlight.current) return;
    if (!normalizedDraft.title) {
      setError('事项标题不能为空。');
      return;
    }
    if (serialized && serialized.length > MAX_MEMO_LENGTH) {
      setError(`便签内容已超出 ${MAX_MEMO_LENGTH} 字上限，请精简后再保存。`);
      return;
    }
    if (newItemText.trim()) {
      setChecklist([...checklist, { id: newChecklistItemId(), text: newItemText.trim(), done: false }]);
      setNewItemText('');
    }
    if (!dirty && !pending.current) {
      onClose();
      return;
    }
    inFlight.current = true;
    onSaving(true);
    setError('');
    try {
      await persist(normalizedDraft, serialized);
    } finally {
      inFlight.current = false;
    }
  }

  async function persist(nextDraft: DailyDraft, memo: string | null) {
    const target = conflict ?? base;
    const onlyMemo = !metaDirty;

    // 自动重试也可能丢失响应，手动重试时复用最后发出的命令。
    let command = pending.current;
    const samePending = command && command.revision >= target.revision && (
      onlyMemo
        ? command.kind === 'memo' && command.memo === memo
        : command.kind === 'edit'
          && sameDraft(command.item, nextDraft)
          && (memoDirty ? command.memo === memo : command.memo === undefined)
    );
    if (!samePending) {
      command = onlyMemo
        ? { kind: 'memo', commandId: newCommandId(), id: base.id, revision: target.revision, memo }
        : {
          kind: 'edit',
          commandId: newCommandId(),
          id: base.id,
          revision: target.revision,
          item: nextDraft,
          ...(memoDirty ? { memo } : {}),
        };
    }

    for (const retried of [false, true]) {
      pending.current = command!;
      try {
        await dailyCommand(command!);
        finish();
        return;
      } catch (failure) {
        if (failure instanceof DailyConflict) {
          if (storage) {
            setConflict(failure.current);
            onSaving(false);
            return;
          }
          if (command!.kind === 'memo') {
            const action = memoConflictAction(target, failure.current, retried);
            if (action === 'retry') {
              command = { ...command!, revision: failure.current.revision, commandId: newCommandId() };
              continue;
            }
            if (action === 'compare') {
              setConflict(failure.current);
              onSaving(false);
              return;
            }
          } else {
            setConflict(failure.current);
            onSaving(false);
            return;
          }
        }
        const retry = storage ? '请核对后再保存。' : conflict ? '可再次点击「用我的覆盖」重试。' : '可再次点击关闭或保存重试。';
        setError(`${failure instanceof Error ? failure.message : '保存失败'} ${retry}`);
        onSaving(false);
        return;
      }
    }
  }

  return <dialog ref={dialog} className="daily-dialog daily-memo-dialog" aria-modal="true" aria-labelledby={titleId}
    onCancel={event => {
      event.preventDefault();
      if (submitting) return;
      if (openPopover) setOpenPopover(null);
      else if (confirmingDelete) setConfirmingDelete(false);
      else onClose();
    }}
    onClick={event => {
      if (event.target === dialog.current) {
        if (openPopover) { setOpenPopover(null); return; }
        if (confirmingDelete) { setConfirmingDelete(false); return; }
        if (!saving && !dirty && !pending.current) onClose();
      }
    }}>
    <form className="daily-memo-panel"
      onClick={event => {
        if (confirmingDelete && event.target instanceof Node && !deleteButton.current?.contains(event.target)) {
          setConfirmingDelete(false);
        }
      }}
      onSubmit={event => { event.preventDefault(); void save(); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
          event.stopPropagation();
          event.preventDefault();
          if (submitting) return;
          if (openPopover) setOpenPopover(null);
          else if (confirmingDelete) setConfirmingDelete(false);
          else onClose();
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.stopPropagation();
          event.preventDefault();
          if (!conflict) void save();
        }
      }}>
      <header className="daily-memo-header daily-detail-header">
        <button
          type="button"
          className="daily-check daily-detail-check"
          role="checkbox"
          aria-checked={!!base.completedAt}
          aria-label={base.completedAt ? `取消完成 ${base.title}` : `完成 ${base.title}`}
          disabled={saving || !writable}
          onClick={() => void toggleComplete()}
        >
          {base.completedAt && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
        </button>
        <input
          id={titleId}
          type="text"
          className={`daily-detail-title${base.completedAt ? ' finished' : ''}`}
          aria-label="事项标题"
          maxLength={200}
          value={draft.title}
          readOnly={saving}
          onChange={event => patchDraft({ title: event.target.value })}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
            }
          }}
        />
        <div className="daily-detail-head-actions">
          <button
            type="button"
            className={`daily-detail-icon-btn daily-detail-star${draft.important ? ' starred' : ''}`}
            aria-pressed={draft.important}
            aria-label={draft.important ? '取消重点' : '标为重点'}
            disabled={saving}
            onClick={() => patchDraft({ important: !draft.important })}
          >
            <Star size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button type="button" className="daily-memo-close" aria-label="关闭详情" disabled={submitting} onClick={closeDetail}>
            <X size={15} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      </header>

      <DailyDetailProps
        draft={draft}
        today={today}
        projects={projects}
        projectNames={projectNames}
        disabled={saving}
        openPopover={openPopover}
        onOpenPopover={setOpenPopover}
        onChange={patchDraft}
      />

      {confirmRunningComplete && !comparing && <div className="daily-detail-confirm-bar" role="alert">
        <span>AI 还在处理，标为完成后它不会停止。</span>
        <div className="daily-detail-confirm-actions">
          <button type="button" className="secondary-button compact" onClick={() => setConfirmRunningComplete(false)}>取消</button>
          <button type="button" className="primary-button compact" disabled={!writable} onClick={() => void toggleComplete(true)}>仍标为完成</button>
        </div>
      </div>}

      <div className="daily-memo-body">
        {!!base.images?.length && <div className="daily-detail-images">
          <DailyItemImages images={base.images} portalRoot={dialog.current} />
        </div>}

        <section className="daily-memo-section daily-memo-checklist-section" aria-label="子项清单">
          <div className="daily-memo-section-head">
            <span className="daily-memo-section-title">子项</span>
            {totalCount > 0 && <div className="daily-memo-progress" aria-label={`已完成 ${doneCount} / ${totalCount}`}>
              <span className={`daily-memo-progress-count${doneCount === totalCount ? ' all-done' : ''}`}>
                {doneCount}/{totalCount}
              </span>
              <span className="daily-memo-progress-track" aria-hidden="true">
                <span className={`daily-memo-progress-fill${doneCount === totalCount ? ' all-done' : ''}`}
                  style={{ width: `${progress}%` }} />
              </span>
            </div>}
          </div>

          {totalCount > 0 && <ul className="daily-memo-checklist">
            {checklist.map((entry, index) => <li key={entry.id} className={`daily-memo-item${entry.done ? ' done' : ''}`}>
              <button type="button" className="daily-memo-item-check" role="checkbox" aria-checked={entry.done}
                aria-label={entry.done ? `取消完成子项 ${entry.text}` : `完成子项 ${entry.text}`}
                disabled={saving} onClick={() => toggleSubItem(entry.id)}>
                {entry.done && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
              </button>
              <input ref={node => {
                if (node) itemInputs.current.set(entry.id, node);
                else itemInputs.current.delete(entry.id);
              }} type="text" className="daily-memo-item-input" aria-label={`子项 ${index + 1}`}
                value={entry.text} readOnly={saving}
                onChange={event => updateSubItem(entry.id, event.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
                    event.preventDefault();
                    const next = checklist[index + 1];
                    if (next) itemInputs.current.get(next.id)?.focus();
                    else addInput.current?.focus();
                  } else if (event.key === 'Backspace' && entry.text === '') {
                    event.preventDefault();
                    removeSubItem(entry.id, true);
                  }
                }} />
              <button type="button" className="daily-memo-item-remove" aria-label={`删除子项 ${entry.text || index + 1}`}
                disabled={saving} onClick={() => removeSubItem(entry.id)}>
                <X size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            </li>)}
          </ul>}

          <div className="daily-memo-add-row">
            <Plus size={14} strokeWidth={2} className="daily-memo-add-icon" aria-hidden="true" />
            <input ref={addInput} type="text" className="daily-memo-add-input" aria-label="添加子项"
              placeholder={totalCount > 0 ? '继续添加子项，回车确认…' : '添加子项，回车确认…'}
              value={newItemText} readOnly={saving}
              onChange={event => setNewItemText(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
                  event.preventDefault();
                  addSubItem();
                }
              }} />
            {newItemText.trim() && <button type="button" className="daily-memo-add-submit" disabled={saving} onClick={addSubItem}>
              添加
            </button>}
          </div>
        </section>

        <section className="daily-memo-section daily-memo-notes-section" aria-label="笔记">
          <div className="daily-memo-section-head">
            <label htmlFor={noteId} className="daily-memo-section-title">笔记</label>
            {serialized && serialized.length > 8000 && <span className={`daily-memo-count${serialized.length > MAX_MEMO_LENGTH ? ' over' : ''}`}>
              {serialized.length}/{MAX_MEMO_LENGTH}
            </span>}
          </div>
          <textarea id={noteId} ref={noteInput} className="daily-memo-textarea" aria-label="便签内容"
            placeholder="写下想法、要点或补充说明…" rows={5} maxLength={MAX_MEMO_LENGTH} autoFocus
            value={note} readOnly={saving} onChange={event => setNote(event.target.value)} />
        </section>

        {conflict && <div className="daily-memo-conflict" role="alert">
          <strong>{metaDirty ? '事项已在别处更新' : '便签已在别处更新'}</strong>
          {comparing && <p>旧草稿仅供核对，不会覆盖最新内容。最新事项：{conflict.title} {conflict.date} {conflict.time}</p>}
          <div>{conflict.memo ?? '（已清空）'}</div>
        </div>}
        {error && <div className="daily-memo-error" role="alert">{error}</div>}
      </div>

      <footer className="daily-memo-footer">
        <div className="daily-memo-footer-left">
          <button
            ref={deleteButton}
            type="button"
            className={`daily-detail-delete${confirmingDelete ? ' confirming' : ''}`}
            disabled={saving || !writable}
            onClick={() => void handleDelete()}
          >
            {confirmingDelete ? '确认删除？' : '删除'}
          </button>
          {!comparing && <span className="daily-memo-shortcut">⌘ / Ctrl + Enter 保存</span>}
        </div>
        <div className="daily-memo-actions">
          <button type="button" className="secondary-button compact" disabled={submitting} onClick={onClose}>{storage ? '关闭' : '取消'}</button>
          {storage && (dirty || comparing) && <button type="button" className="secondary-button compact" disabled={submitting} onClick={finish}>丢弃草稿</button>}
          {conflict && !storage && <button type="button" className="secondary-button compact" disabled={saving} onClick={finish}>采用最新</button>}
          {!comparing && <button type="submit" className="primary-button compact" disabled={!writable || saving || !normalizedDraft.title}>
            {conflict ? '用我的覆盖' : '保存'}
          </button>}
        </div>
      </footer>
    </form>
  </dialog>;
}
