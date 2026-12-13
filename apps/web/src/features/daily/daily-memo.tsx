import { useRef, useState } from 'react';
import { StickyNote } from 'lucide-react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { dailyCommand, DailyConflict } from './daily-api.js';
import { memoConflictAction } from './daily-view.js';

export type MemoPanel = 'memo' | 'saving' | null;

function preview(text: string) {
  const chars = Array.from(text);
  return chars.length > 120 ? `${chars.slice(0, 120).join('')}…` : text;
}

export function useDailyMemo({ item, panel, setPanel, onChange, className = '', disabled }: {
  item: DailyItem; panel: MemoPanel; setPanel: (panel: MemoPanel) => void; onChange: () => void;
  className?: string; disabled?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const saving = panel === 'saving';
  function close() {
    setPanel(null);
    requestAnimationFrame(() => button.current?.focus());
  }

  return {
    button: <button type="button" ref={button} className={`${className}${item.memo ? ' has-memo' : ''}`}
      title={item.memo ? preview(item.memo) : '添加便签'} aria-label={`便签 ${item.title}`}
      aria-description={item.memo ? '已有便签' : undefined} aria-expanded={!!panel}
      disabled={disabled || saving} onClick={() => panel ? close() : setPanel('memo')}>
      <StickyNote aria-hidden="true" />
    </button>,
    editor: panel && <DailyMemo item={item} saving={saving} onSaving={value => setPanel(value ? 'saving' : 'memo')}
      onClose={close} onChange={onChange} />,
  };
}

function DailyMemo({ item, saving, onSaving, onClose, onChange }: {
  item: DailyItem; saving: boolean; onSaving: (saving: boolean) => void; onClose: () => void; onChange: () => void;
}) {
  // 列表刷新不能推进草稿的基准版本，否则可能覆盖尚未看到的修改。
  const [base] = useState(item);
  const [text, setText] = useState(item.memo ?? '');
  const [conflict, setConflict] = useState<DailyItem | null>(null);
  const [error, setError] = useState('');
  const pending = useRef<Extract<DailyCommand, { kind: 'memo' }> | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  function finish() {
    onClose();
    onChange();
  }

  async function save() {
    if (saving) return;
    onSaving(true);
    setError('');
    const target = conflict ?? base;
    const memo = text.trim() ? text : null;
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

  return <form className="daily-memo" onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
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
    <textarea ref={input} aria-label="便签内容" placeholder="写下便签…" rows={3} maxLength={10000} autoFocus
      value={text} readOnly={saving} onChange={event => setText(event.target.value)} />
    {conflict && <div className="daily-memo-conflict" role="alert">便签已在别处更新
      <div>{conflict.memo ?? '（已清空）'}</div>
    </div>}
    {error && <div role="alert">{error}</div>}
    <div className="daily-memo-actions">
      {text && <button type="button" className="secondary-button compact" disabled={saving}
        onClick={() => { setText(''); input.current?.focus(); }}>清空</button>}
      <button type="button" className="secondary-button compact" disabled={saving} onClick={onClose}>取消</button>
      {conflict && <button type="button" className="secondary-button compact" disabled={saving} onClick={finish}>采用最新</button>}
      <button type="submit" className="primary-button compact" disabled={saving}>{conflict ? '用我的覆盖' : '保存'}</button>
    </div>
  </form>;
}
