import { useEffect, useId, useRef, useState } from 'react';
import { Check, Plus, StickyNote, X } from 'lucide-react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { dailyCommand, DailyConflict } from './daily-api.js';
import {
  memoPreview,
  newChecklistItemId,
  parseMemoContent,
  serializeMemoContent,
  type MemoChecklistItem,
} from './daily-memo-content.js';
import { memoConflictAction } from './daily-view.js';

export type MemoPanel = 'memo' | 'saving' | null;

const MAX_MEMO_LENGTH = 10000;

export function useDailyMemo({ item, panel, setPanel, onChange, className = '', disabled, projectName }: {
  item: DailyItem; panel: MemoPanel; setPanel: (panel: MemoPanel) => void; onChange: () => void;
  className?: string; disabled?: boolean; projectName?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const saving = panel === 'saving';
  function close() {
    setPanel(null);
    requestAnimationFrame(() => button.current?.focus());
  }

  return {
    button: <Tooltip content={item.memo ? memoPreview(item.memo) : '添加便签'}><button type="button" ref={button} className={`${className}${item.memo ? ' has-memo' : ''}`}
      aria-label={`便签 ${item.title}`}
      aria-description={item.memo ? '已有便签' : undefined} aria-expanded={!!panel}
      disabled={disabled || saving} onClick={() => panel ? close() : setPanel('memo')}>
      <StickyNote aria-hidden="true" />
    </button></Tooltip>,
    editor: panel && <DailyMemo item={item} {...(projectName ? { projectName } : {})} saving={saving}
      onSaving={value => setPanel(value ? 'saving' : 'memo')}
      onClose={close} onChange={onChange} />,
  };
}

function DailyMemo({ item, projectName, saving, onSaving, onClose, onChange }: {
  item: DailyItem; projectName?: string; saving: boolean;
  onSaving: (saving: boolean) => void; onClose: () => void; onChange: () => void;
}) {
  // 列表刷新不能推进草稿的基准版本，否则可能覆盖尚未看到的修改。
  const [base] = useState(item);
  const [initial] = useState(() => parseMemoContent(item.memo));
  const [checklist, setChecklist] = useState<MemoChecklistItem[]>(initial.checklist);
  const [newItemText, setNewItemText] = useState('');
  const [note, setNote] = useState(initial.note);
  const [conflict, setConflict] = useState<DailyItem | null>(null);
  const [error, setError] = useState('');

  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<Extract<DailyCommand, { kind: 'memo' }> | null>(null);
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
  const dirty = (serialized ?? '') !== (base.memo ?? '');
  const hasContent = checklist.length > 0 || newItemText.trim().length > 0 || note.length > 0;
  const doneCount = checklist.filter(entry => entry.done).length;
  const totalCount = checklist.length;
  const progress = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  function finish() {
    onClose();
    onChange();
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

  function clearAll() {
    if (saving) return;
    setChecklist([]);
    setNewItemText('');
    setNote('');
    setError('');
    noteInput.current?.focus();
  }

  async function save() {
    if (saving) return;
    const nextChecklist = newItemText.trim()
      ? [...checklist, { id: newChecklistItemId(), text: newItemText.trim(), done: false }]
      : checklist;
    const memo = serializeMemoContent(nextChecklist, note);
    if (memo && memo.length > MAX_MEMO_LENGTH) {
      setError(`便签内容已超出 ${MAX_MEMO_LENGTH} 字上限，请精简后再保存。`);
      return;
    }
    if (newItemText.trim()) {
      setChecklist(nextChecklist);
      setNewItemText('');
    }
    onSaving(true);
    setError('');
    const target = conflict ?? base;
    // 自动重试也可能丢失响应，手动重试时复用最后发出的命令。
    let command = pending.current;
    if (!command || command.memo !== memo || command.revision < target.revision) {
      command = { kind: 'memo', commandId: newCommandId(), id: base.id, revision: target.revision, memo };
    }
    for (const retried of [false, true]) {
      pending.current = command;
      try {
        await dailyCommand(command);
        finish();
        return;
      } catch (failure) {
        if (failure instanceof DailyConflict) {
          const action = memoConflictAction(target, failure.current, retried);
          if (action === 'retry') {
            command = { ...command, revision: failure.current.revision, commandId: newCommandId() };
            continue;
          }
          if (action === 'compare') {
            setConflict(failure.current);
            onSaving(false);
            return;
          }
        }
        setError(failure instanceof Error ? failure.message : '便签保存失败，请重试。');
        onSaving(false);
        return;
      }
    }
  }

  return <dialog ref={dialog} className="daily-dialog daily-memo-dialog" aria-labelledby={titleId}
    onCancel={event => {
      event.preventDefault();
      if (!saving) onClose();
    }}
    onClick={event => {
      if (event.target === dialog.current && !saving && !dirty) onClose();
    }}>
    <form className="daily-memo-panel" onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        if (!saving) onClose();
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.stopPropagation();
        event.preventDefault();
        if (!conflict) void save();
      }
    }}>
      <header className="daily-memo-header">
        <div className="daily-memo-heading">
          <h2 id={titleId} className={base.completedAt ? 'finished' : undefined}>{base.title}</h2>
          {(base.time || projectName || base.deadline || base.completedAt) && <div className="daily-memo-meta">
            {base.time && <span className="daily-memo-meta-time">{base.time}</span>}
            {projectName && <span className="daily-memo-meta-project">{projectName}</span>}
            {base.deadline && <span className="daily-memo-meta-deadline">{base.deadline.time} 前</span>}
            {base.completedAt && <span className="daily-memo-meta-done">已完成</span>}
          </div>}
        </div>
        <button type="button" className="daily-memo-close" aria-label="关闭便签" disabled={saving} onClick={onClose}>
          <X size={15} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </header>

      <div className="daily-memo-body">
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
          <strong>便签已在别处更新</strong>
          <div>{conflict.memo ?? '（已清空）'}</div>
        </div>}
        {error && <div className="daily-memo-error" role="alert">{error}</div>}
      </div>

      <footer className="daily-memo-footer">
        <div className="daily-memo-footer-left">
          {hasContent && <button type="button" className="secondary-button compact daily-memo-clear" disabled={saving} onClick={clearAll}>
            清空
          </button>}
          <span className="daily-memo-shortcut">⌘ / Ctrl + Enter 保存</span>
        </div>
        <div className="daily-memo-actions">
          <button type="button" className="secondary-button compact" disabled={saving} onClick={onClose}>取消</button>
          {conflict && <button type="button" className="secondary-button compact" disabled={saving} onClick={finish}>采用最新</button>}
          <button type="submit" className="primary-button compact" disabled={saving}>{conflict ? '用我的覆盖' : '保存'}</button>
        </div>
      </footer>
    </form>
  </dialog>;
}
