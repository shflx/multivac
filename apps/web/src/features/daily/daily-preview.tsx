import { useEffect, useRef, useState } from 'react';
import type { DailyCommand, DailyDraft, DailyPreviewInput } from '@multivac/contracts';
import { dailyPreview } from './daily-api.js';
import { parseDailyLines } from './daily-parser.js';
import type { DailyMutate } from './daily-row.js';
import { DailyFields } from './daily-tags.js';
import { dayLabel, type DailyProject } from './daily-view.js';

type Row = { item: DailyDraft; selected: boolean; editing: boolean };

function highlight(text: string, rows: Row[]) {
  const ranges = rows.flatMap(({ item }) => {
    const quote = item.source?.quote;
    const from = quote ? text.indexOf(quote) : -1;
    return quote && from >= 0 ? [{ from, to: from + quote.length }] : [];
  }).sort((a, b) => a.from - b.from);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && last.to >= range.from) last.to = Math.max(last.to, range.to);
    else merged.push(range);
  }
  return <>{merged.map(({ from, to }, index) => <span key={from}>{text.slice(merged[index - 1]?.to ?? 0, from)}<mark>{text.slice(from, to)}</mark></span>)}
    {text.slice(merged.at(-1)?.to ?? 0)}</>;
}

export function DailyPreviewDialog({ input, today, projects, mutate, onClose }: {
  input: DailyPreviewInput; today: string; projects: readonly DailyProject[]; mutate: DailyMutate; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [label, setLabel] = useState('手动粘贴');
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [modelUsed, setModelUsed] = useState(true);
  const pending = useRef<Extract<DailyCommand, { kind: 'create' }> | null>(null);
  const source = useRef<AbortController | null>(null);

  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    source.current = controller;
    setLoading(true); setError('');
    // 等开发模式的 StrictMode 完成首次模拟卸载后，再发起单次模型请求。
    const start = window.setTimeout(() => {
      void dailyPreview(input, controller.signal).then(({ items }) => {
        if (controller.signal.aborted) return;
        setRows(items.map(item => ({ item, selected: true, editing: false })));
        setModelUsed(true); setLoading(false);
      }, error => {
        if (controller.signal.aborted) return;
        setError(error instanceof Error ? error.message : String(error)); setLoading(false);
      });
    }, 0);
    return () => { window.clearTimeout(start); controller.abort(); };
  }, [input, attempt]);

  const selected = rows.filter(row => row.selected);
  const invalid = selected.some(({ item }) => !item.title.trim() || item.title.length > 200 || (item.source?.quote.length ?? 0) > 12000);
  function patch(index: number, changes: Partial<Row>) { setRows(values => values.map((row, i) => i === index ? { ...row, ...changes } : row)); }
  function useLines() {
    source.current?.abort();
    const items = parseDailyLines(input.text, today, input.fallbackDate, projects);
    if (items.length > 100 || items.some(item => (item.source?.quote.length ?? 0) > 12000)) {
      setLoading(false); setError('按行添加最多支持 100 条，每行原话最多 12000 字。请分批粘贴。'); return;
    }
    setRows(items.map(item => ({ item, selected: true, editing: item.title.length > 200 })));
    setLoading(false); setError(''); setModelUsed(false);
  }
  async function add() {
    if (!selected.length || invalid || saving) return;
    const items = selected.map(({ item }) => ({ ...item, source: item.source ? { ...item.source, label } : null }));
    const command = pending.current && JSON.stringify(pending.current.items) === JSON.stringify(items) ? pending.current
      : { kind: 'create' as const, commandId: crypto.randomUUID(), items };
    pending.current = command;
    setSaving(true); setError('');
    try {
      if (await mutate(command)) onClose();
      else setError('添加未确认，请使用相同内容重试。');
    } finally { setSaving(false); }
  }

  return <dialog ref={dialog} aria-labelledby="daily-preview-title" className="daily-dialog daily-preview"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2 id="daily-preview-title">从粘贴内容生成事项</h2><button type="button" aria-label="关闭预览" disabled={saving} onClick={onClose}>✕</button></header>
    <div className="daily-preview-split">
      <div className="daily-preview-source"><h3>粘贴的内容</h3>{highlight(input.text, rows)}</div>
      <div className="daily-preview-output"><h3>拆分结果 · {rows.length} 条</h3>
        {loading && <p role="status">正在拆分…</p>}
        {error && <p role="alert">{error}</p>}
        {!loading && !error && rows.length === 0 && <p>没有识别出事项。</p>}
        {invalid && <p role="alert">请把选中的事项标题调整为 1–200 字。</p>}
        {rows.map(({ item, selected, editing }, index) => <div className={`daily-extract${selected ? '' : ' excluded'}`} key={index}>
          <input type="checkbox" aria-label={`添加 ${item.title}`} checked={selected} disabled={saving} onChange={event => patch(index, { selected: event.target.checked })} />
          <div>
            {editing ? <input aria-label="预览事项标题" value={item.title} disabled={saving} onChange={event => patch(index, { item: { ...item, title: event.target.value } })} /> : <div>{item.title}</div>}
            <div className="daily-extract-tags">
              <button type="button" className="daily-tag" disabled={saving} onClick={() => patch(index, { editing: !editing })}>{item.kind === 'bug' ? 'bug' : '事项'} · 修改标签</button>
              {(item.date || item.time) && <button type="button" className="daily-tag time" disabled={saving} onClick={() => patch(index, { editing: !editing })}>{item.date && dayLabel(item.date, today).split(' · ')[0]} {item.time}</button>}
              {item.important && <span className="daily-tag important">★ 重点</span>}
              {item.deadline && <span className="daily-tag">截止 {dayLabel(item.deadline.date, today).split(' · ')[0]} {item.deadline.time} 前</span>}
              {item.projectId && <button type="button" className="daily-tag project" disabled={saving} onClick={() => patch(index, { editing: !editing })}>{projects.find(p => p.projectId === item.projectId)?.name ?? '项目'}{modelUsed && ' · 建议'}</button>}
              <span className="daily-tag source">{label}</span>
            </div>
            {item.source && <blockquote className="daily-quote">{item.source.quote}</blockquote>}
            {editing && <fieldset disabled={saving}><DailyFields item={item} projects={projects} today={today} kind onChange={changes => patch(index, { item: { ...item, ...changes } })} /></fieldset>}
          </div>
        </div>)}
      </div>
    </div>
    <footer>
      <label>来源 <select value={label} disabled={saving} onChange={event => setLabel(event.target.value)}><option>手动粘贴</option><option>微信</option></select></label>
      <span>{modelUsed ? '全局默认模型拆分' : '本地按行识别'}</span>
      {error && !rows.length && <button type="button" onClick={() => setAttempt(value => value + 1)}>重试拆分</button>}
      {modelUsed && <button type="button" disabled={saving} onClick={useLines}>按行添加</button>}
      <button type="button" disabled={saving} onClick={onClose}>取消</button>
      <button type="button" className="daily-primary" disabled={loading || saving || !selected.length || invalid} onClick={() => void add()}>添加 {selected.length} 条</button>
    </footer>
  </dialog>;
}
