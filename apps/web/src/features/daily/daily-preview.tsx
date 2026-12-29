import { useEffect, useId, useRef, useState } from 'react';
import { Star } from 'lucide-react';
import { validDailyDate, type DailyCommand, type DailyDraft, type DailyPreviewResult } from '@multivac/contracts';
import { mobileWritable, useMobileWritable } from '../../data/mobile-runtime.js';
import type { PreviewDraft } from '../../data/mobile-daily.js';
import { newCommandId } from '../../data/command-id.js';
import { dailyPreview, type DailyAnalysisInput } from './daily-api.js';
import type { DailyMutate } from './daily-row.js';
import { DailyFields } from './daily-tags.js';
import { dayLabel, type DailyProject } from './daily-view.js';

type Review = DailyPreviewResult['items'][number]['review'][number];
type Row = PreviewDraft['rows'][number];
const reviewLabels: Record<Review, string> = { quote: '原话需核对', date: '日期需核对', deadline: '截止日期需核对' };

function revealEditor(editor: HTMLFieldSetElement | null) {
  editor?.scrollIntoView({ block: 'nearest' });
}

export function DailyPreview({ input, today, projects, mutate, saving, onSavingChange, onClose, restored, onDraft }: {
  restored: PreviewDraft | null; onDraft: (value: PreviewDraft) => void;
  input: DailyAnalysisInput; today: string; projects: readonly DailyProject[]; mutate: DailyMutate;
  saving: boolean; onSavingChange: (saving: boolean) => void; onClose(added: boolean): void;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const writable = useMobileWritable();
  const rows = restored?.rows ?? [];
  const skipped = restored?.skipped ?? 0;
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(!restored);
  const [error, setError] = useState('');
  const pending = useRef<Extract<DailyCommand, { kind: 'create' }> | null>(null);

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    // 已恢复的预览包含人工编辑，不能再发分析请求覆盖它。
    if (restored) return;
    const controller = new AbortController();
    setLoading(true); setError('');
    // 等开发模式的 StrictMode 完成首次模拟卸载后，再发起单次模型请求。
    const start = window.setTimeout(() => {
      if (!mobileWritable()) {
        setLoading(false); setError('未连接，请连接后重试分析。'); return;
      }
      void dailyPreview(input, controller.signal).then(({ items, skipped }) => {
        if (controller.signal.aborted) return;
        const rows = items.map(({ draft, review, deadlineTime }, id) => ({ id, item: draft, review, deadlineTime: deadlineTime ?? '', selected: !review.length, editing: false }));
        onDraft({ rows, skipped });
        setLoading(false);
      }, error => {
        if (controller.signal.aborted) return;
        setError(error instanceof Error ? error.message : String(error)); setLoading(false);
      });
    }, 0);
    return () => { window.clearTimeout(start); controller.abort(); };
  }, [input, attempt, restored, onDraft]);

  const selected = rows.filter(row => row.selected);
  const invalid = selected.some(({ item }) => !item.title.trim() || item.title.length > 200 || (item.source?.quote.length ?? 0) > 12000);
  function patch(id: number, changes: Partial<Row>) {
    onDraft({ skipped, rows: rows.map(row => row.id === id ? { ...row, ...changes } : row) });
  }
  function resolve(row: Row, field: Review, changes: Partial<DailyDraft>) {
    patch(row.id, { item: { ...row.item, ...changes }, review: row.review.filter(reason => reason !== field) });
  }
  async function add() {
    if (!mobileWritable() || !selected.length || invalid || saving) return;
    const items = selected.map(({ item }) => item);
    const command = pending.current && JSON.stringify(pending.current.items) === JSON.stringify(items) ? pending.current
      : { kind: 'create' as const, commandId: newCommandId(), items };
    pending.current = command;
    onSavingChange(true); setError('');
    try {
      if (await mutate(command)) {
        pending.current = null;
        const remaining = rows.filter(row => !row.selected);
        if (remaining.length) onDraft({ rows: remaining, skipped });
        else onClose(true);
      } else setError('添加未确认，请使用相同内容重试。');
    } finally { onSavingChange(false); }
  }

  return <section aria-labelledby={titleId} className="daily-preview" onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!saving) onClose(false);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      const target = event.target as HTMLElement | null;
      const inControl = target?.closest('button, input, select, textarea, a');
      if (!inControl || event.ctrlKey || event.metaKey) {
        if (loading || saving || !selected.length || invalid) return;
        event.preventDefault();
        event.stopPropagation();
        void add();
      }
    }
  }}>
    <header><h3 ref={heading} tabIndex={-1} id={titleId}>事项分析</h3>
      <span role="status">{loading ? '正在分析…' : `识别出 ${rows.length} 条`}</span></header>
    <div className="daily-preview-output">
      {error && <p role="alert">{error}</p>}
      {!loading && skipped > 0 && <p role="status">有 {skipped} 条结果的字段无效，未显示。</p>}
      {!loading && !error && !skipped && rows.length === 0 && <p>没有识别出事项。</p>}
      {invalid && <p role="alert">请把选中的事项标题调整为 1–200 字。</p>}
      {rows.map(row => {
        const { id, item, review, selected, editing, projectEdited, quote = '' } = row;
        const validQuote = !!quote.trim() && input.text.includes(quote);
        return <div className={`daily-extract${selected || review.length ? '' : ' excluded'}`} key={id}>
          <input type="checkbox" aria-label={`添加 ${item.title}`} checked={selected} disabled={saving || !!review.length} onChange={event => patch(id, { selected: event.target.checked })} />
          <div className="daily-extract-summary">
            {!editing && <div className="daily-extract-title">{item.title}</div>}
            <div className="daily-extract-tags">
              {(item.date || item.time) && <span className="daily-tag time">{item.date && dayLabel(item.date, today).split(' · ')[0]} {item.time}</span>}
              {item.important && <span className="daily-tag important"><Star size={11} aria-hidden="true" />重点</span>}
              {item.deadline && <span className="daily-tag">截止 {dayLabel(item.deadline.date, today).split(' · ')[0]} {item.deadline.time} 前</span>}
              {item.projectId && <span className="daily-tag project">{projects.find(p => p.projectId === item.projectId)?.name ?? '项目'}{!projectEdited && ' · 建议'}</span>}
              {review.map(reason => <span className="daily-tag important" key={reason}>{reviewLabels[reason]}</span>)}
            </div>
          </div>
          <button type="button" className="daily-extract-edit" aria-label={`${editing ? '收起编辑' : '编辑'} ${item.title}`}
            aria-expanded={editing} disabled={saving} onClick={() => patch(id, { editing: !editing })}>
            {editing ? '收起' : '编辑'}
          </button>
          {editing && <fieldset ref={revealEditor} className="daily-extract-editor" aria-label="编辑事项" disabled={saving}>
            <label className="daily-extract-title-field">标题
              <input value={item.title} onChange={event => patch(id, { item: { ...item, title: event.target.value } })} />
            </label>
            {!!review.length && input.text && <div className="daily-extract-quote">
              <label>输入原文<textarea readOnly value={input.text} rows={4} /></label>
            </div>}
            {review.includes('quote') && <div className="daily-extract-quote">
              <label>引用原话<textarea value={quote} rows={2} maxLength={12000} placeholder="从输入原文复制一段连续文字"
                onChange={event => patch(id, { quote: event.target.value })} /></label>
              {quote && !validQuote && <span>请使用能在输入原文中原样找到的文字。</span>}
              <div className="daily-inline-actions">
                <button type="button" disabled={!validQuote} onClick={() => resolve(row, 'quote', { source: { label: '手动粘贴', quote } })}>确认引用</button>
                <button type="button" onClick={() => resolve(row, 'quote', { source: null })}>无引用添加</button>
              </div>
            </div>}
            <DailyFields item={item} projects={projects} today={today}
              deadlineReview={review.includes('deadline') ? {
                date: row.deadlineDate ?? '', time: row.deadlineTime,
                onChange: (date, time) => {
                  if (validDailyDate(date) && time) resolve(row, 'deadline', { deadline: { date, time } });
                  else patch(id, { deadlineDate: date, deadlineTime: time });
                },
              } : null}
              onChange={changes => {
                if (review.includes('date') && changes.date && validDailyDate(changes.date)) resolve(row, 'date', changes);
                else patch(id, { item: { ...item, ...changes }, projectEdited: projectEdited || 'projectId' in changes });
              }}
              actions={review.some(reason => reason !== 'quote') && <>
                {review.includes('date') && <button type="button" onClick={() => resolve(row, 'date', { date: null })}>日期留空</button>}
                {review.includes('deadline') && <button type="button" onClick={() => resolve(row, 'deadline', { deadline: null })}>截止日期留空</button>}
              </>} />
          </fieldset>}
        </div>;
      })}
    </div>
    <footer>
      {error && !rows.length && <button type="button" disabled={!writable} onClick={() => setAttempt(value => value + 1)}>重试分析</button>}
      <button type="button" disabled={saving} onClick={() => onClose(false)}>取消</button>
      <button type="button" className="daily-primary" disabled={!writable || loading || saving || !selected.length || invalid} onClick={() => void add()}>添加 {selected.length} 条</button>
    </footer>
  </section>;
}
