import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react';
import { Hash, Search, X } from 'lucide-react';
import { DAILY_REFERENCE_LIMIT, type DailyReferenceLabel } from '@multivac/contracts';
import { dailyReferenceCandidates } from '../daily/daily-api.js';
import type { AssistantSession } from './assistant-session.js';
import { advanceComposerHashTrigger, consumeComposerHashTrigger, hashTriggerAtSelection, type ComposerHashTrigger, type ComposerHashTriggerReplacement } from './composer-hash-trigger.js';
import { dailyMatches } from './daily-reference-query.js';
import './daily-reference-picker.css';

type Picker = { kind: 'closed' } | { kind: 'menu'; query: string } | { kind: 'typed'; trigger: ComposerHashTrigger };
type Candidates = { kind: 'loading' } | { kind: 'ready'; items: DailyReferenceLabel[] } | { kind: 'error'; message: string };
type DraftEdit =
  | { kind: 'type'; text: string; trigger: ComposerHashTrigger | null; loadCandidates: boolean }
  | ({ kind: 'choose' } & ComposerHashTriggerReplacement);
const CLOSED: Picker = { kind: 'closed' };
const LOADING: Candidates = { kind: 'loading' };

export function useDailyReferencePicker(projectId: string | null, session: AssistantSession, composer: RefObject<HTMLTextAreaElement | null>, inputText: string, draftForText: (text: string) => string) {
  const [picker, setPicker] = useState<Picker>(CLOSED);
  const [result, setResult] = useState<Candidates>(LOADING);
  const [index, setIndex] = useState(0);
  const pendingEdit = useRef<DraftEdit | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selected = session.pageState.dailyItems ?? [];
  const disabled = session.submitting || selected.length >= DAILY_REFERENCE_LIMIT;
  const open = Boolean(projectId) && !disabled && picker.kind !== 'closed';
  const typedTrigger = picker.kind === 'typed' ? picker.trigger : null;
  const query = typedTrigger?.query ?? (picker.kind === 'menu' ? picker.query : '');
  const options = result.kind === 'ready' ? dailyMatches(result.items, selected, query) : [];
  const position = Math.min(index, options.length - 1);
  const activeId = position >= 0 ? `${listId}-${position}` : undefined;

  // 会话宿主在布局 effect 中发布草稿。若弹层先重渲染，受控输入框会被写回旧值，导致光标跳到末尾。
  useLayoutEffect(() => {
    const edit = pendingEdit.current;
    pendingEdit.current = null;
    if (!edit || edit.text !== inputText) return;
    if (edit.kind === 'choose') {
      composer.current?.setSelectionRange(edit.caret, edit.caret);
    } else if (edit.trigger) {
      if (edit.loadCandidates) setResult(LOADING);
      setIndex(0);
      setPicker({ kind: 'typed', trigger: edit.trigger });
    } else {
      setPicker(CLOSED);
    }
  }, [inputText, composer]);

  useEffect(() => { setPicker(CLOSED); }, [projectId, disabled]);
  useEffect(() => {
    if (!open || !projectId) return;
    const controller = new AbortController();
    void dailyReferenceCandidates(projectId, controller.signal).then(items => {
      if (!controller.signal.aborted) setResult({ kind: 'ready', items });
    }, error => {
      if (!controller.signal.aborted) setResult({ kind: 'error', message: error instanceof Error ? error.message : '无法读取开发事项。' });
    });
    const closeOutside = (event: PointerEvent) => {
      if (event.target !== composer.current && !(popup.current && event.composedPath().includes(popup.current))) setPicker(CLOSED);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => { controller.abort(); document.removeEventListener('pointerdown', closeOutside); };
  }, [open, projectId, composer]);
  useEffect(() => { if (picker.kind === 'menu') search.current?.focus({ preventScroll: true }); }, [picker.kind]);
  useEffect(() => {
    if (picker.kind === 'typed' && result.kind === 'ready' && !options.length) setPicker(CLOSED);
  }, [picker.kind, result.kind, options.length]);
  useEffect(() => { activeOption.current?.scrollIntoView({ block: 'nearest' }); }, [activeId, query]);

  useEffect(() => {
    const input = composer.current;
    if (!open || !typedTrigger || !input) return;
    const closeOnSelectionChange = () => {
      if (!hashTriggerAtSelection(typedTrigger, input)) setPicker(CLOSED);
    };
    input.addEventListener('selectionchange', closeOnSelectionChange);
    return () => input.removeEventListener('selectionchange', closeOnSelectionChange);
  }, [open, typedTrigger, composer]);

  function choose(item: DailyReferenceLabel) {
    const input = composer.current;
    let draft: string | undefined;
    if (typedTrigger) {
      const replacement = input && consumeComposerHashTrigger(input, typedTrigger);
      if (!replacement) { setPicker(CLOSED); return; }
      draft = draftForText(replacement.text);
      pendingEdit.current = { kind: 'choose', ...replacement };
    }
    session.setDailyItems([...selected, item], draft);
    setPicker(CLOSED);
    input?.focus();
  }

  function remove(item: DailyReferenceLabel) {
    session.setDailyItems(selected.filter(label => label.id !== item.id));
    composer.current?.focus();
  }

  function pickerKeys(event: KeyboardEvent, close: () => void): boolean {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setIndex(Math.max(0, Math.min(options.length - 1, position + (event.key === 'ArrowDown' ? 1 : -1))));
    else if (event.key === 'Enter') { const item = options[position]; if (item) choose(item); }
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function onChange(event: ChangeEvent<HTMLTextAreaElement>) {
    if (!projectId || disabled) return;
    const after = event.currentTarget.value;
    const caret = event.currentTarget.selectionStart;
    const input = event.nativeEvent;
    const trigger = advanceComposerHashTrigger(typedTrigger, inputText, after, caret,
      input instanceof InputEvent && input.data === '#' && input.inputType === 'insertText');
    if (trigger || typedTrigger) pendingEdit.current = { kind: 'type', text: after, trigger, loadCandidates: !open };
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (open && picker.kind === 'typed') {
      if (pickerKeys(event, () => setPicker(CLOSED))) return true;
      if (event.key === '@') setPicker(CLOSED);
    }
    if (!session.submitting && event.key === 'Backspace' && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
      const last = selected.at(-1);
      if (last) { event.preventDefault(); remove(last); return true; }
    }
    return false;
  }

  return {
    openMenu: projectId ? { disabled, open: () => { setIndex(0); setResult(LOADING); setPicker({ kind: 'menu', query: '' }); } } : undefined,
    dismiss: () => setPicker(CLOSED),
    onChange, onKeyDown,
    inputProps: open && picker.kind === 'typed' ? { 'aria-controls': listId, 'aria-activedescendant': activeId } : {},
    labels: selected.length ? <DailyReferenceLabels items={selected} remove={remove} disabled={session.submitting} /> : null,
    view: open && <div className="agent-invoke-menu daily-reference-menu" ref={popup}
      onBlur={event => { if (picker.kind === 'menu' && !event.currentTarget.contains(event.relatedTarget)) setPicker(CLOSED); }}>
      <div className="agent-invoke-heading"><strong>关联开发事项</strong><span>{selected.length}/{DAILY_REFERENCE_LIMIT}</span></div>
      {picker.kind === 'menu' && <label className="agent-invoke-search"><Search aria-hidden="true" />
        <input ref={search} aria-label="搜索开发事项" placeholder="按事项标题搜索…" aria-controls={listId} aria-activedescendant={activeId}
          value={query} onChange={event => { setIndex(0); setPicker({ kind: 'menu', query: event.currentTarget.value }); }}
          onKeyDown={event => pickerKeys(event, () => { setPicker(CLOSED); composer.current?.focus(); })} />
      </label>}
      {result.kind === 'loading' && <div className="daily-reference-status" role="status">正在读取开发事项…</div>}
      {result.kind === 'error' && <div className="daily-reference-status" role="alert">{result.message}</div>}
      <div className="agent-invoke-options" id={listId} role="listbox" aria-label="开发事项">
        {options.map((item, i) => <button key={item.id} id={`${listId}-${i}`} ref={i === position ? activeOption : undefined} type="button" role="option"
          aria-selected={i === position} data-active={i === position} onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <span className="agent-option-icon"><Hash aria-hidden="true" /></span><span className="agent-option-copy"><strong>{item.title}</strong></span>
        </button>)}
      </div>
      {result.kind === 'ready' && !options.length && <div className="daily-reference-status">{query.trim() ? '没有匹配的开发事项' : '没有可关联的开发事项'}</div>}
      <div className="agent-invoke-footer"><span>仅用于本轮消息</span><span aria-hidden="true">↑↓ 切换 · ↵ 选择 · Esc 关闭</span></div>
    </div>,
  };
}

export function DailyReferenceLabels({ items, remove, disabled }: { items: readonly DailyReferenceLabel[]; remove?: (item: DailyReferenceLabel) => void; disabled?: boolean }) {
  return <div className={`daily-reference-labels${remove ? ' draft' : ''}`} role="group" aria-label="引用的开发事项">
    {items.map(item => <span className="daily-reference-label" key={item.id} title={item.title}>
      <Hash aria-hidden="true" /><span>{item.title}</span>
      {remove && <button type="button" aria-label={`移除开发事项：${item.title}`} disabled={disabled} onClick={() => remove(item)}><X aria-hidden="true" /></button>}
    </span>)}
  </div>;
}
