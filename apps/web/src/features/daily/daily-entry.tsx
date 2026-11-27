import { useRef, useState } from 'react';
import type { DailyCommand, DailyDraft } from '@multivac/contracts';
import { DailyFields } from './daily-tags.js';
import { dayLabel, type DailyProject } from './daily-view.js';
import { dailyPasteThreshold, parseDaily, parseDailyLines } from './daily-parser.js';
import type { DailyMutate } from './daily-row.js';

export function DailyEntry({ today, date, projects, mutate, onSplit }: {
  today: string; date: string | null; projects: readonly DailyProject[]; mutate: DailyMutate; onSplit?: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const [patch, setPatch] = useState<Partial<DailyDraft>>({});
  const [editTags, setEditTags] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<Extract<DailyCommand, { kind: 'create' }> | null>(null);
  const shadow = useRef<HTMLDivElement>(null);
  const { item: parsed, tokens } = parseDaily(text, today, date, projects);
  const item = { ...parsed, ...patch };
  const project = projects.find(p => p.projectId === item.projectId);
  const syncScroll = (input: HTMLInputElement) => { if (shadow.current) shadow.current.scrollLeft = input.scrollLeft; };

  async function create(items: DailyDraft[]) {
    if (busy || !items.length) return;
    if (items.some(item => !item.title || item.title.length > 200)) { setError('请填写 1–200 字的事项标题。'); return; }
    setError('');
    const command = pending.current && JSON.stringify(pending.current.items) === JSON.stringify(items) ? pending.current
      : { kind: 'create' as const, commandId: crypto.randomUUID(), items };
    pending.current = command;
    setBusy(true);
    try {
      if (await mutate(command)) {
        pending.current = null;
        setText(''); setPatch({}); setEditTags(false);
      }
    } finally { setBusy(false); }
  }

  return <>
    <form className="daily-entry" onSubmit={event => { event.preventDefault(); if (text.trim()) void create([item]); }}>
      <div className="daily-entry-line"><span aria-hidden="true">＋</span>
        <div className="daily-entry-text">
          <div ref={shadow} className="daily-entry-shadow" aria-hidden="true">
            {tokens.map(({ start, end, kind }, index) => <span key={start}>{text.slice(tokens[index - 1]?.end ?? 0, start)}
              <mark className={kind}>{text.slice(start, end)}</mark></span>)}{text.slice(tokens.at(-1)?.end ?? 0)}
          </div>
          <input aria-label="写下事项" placeholder="写下事项，回车新建；粘贴多行会生成多条"
            value={text} disabled={busy} onChange={event => {
              setText(event.target.value); setPatch({}); setError('');
            }} onScroll={event => syncScroll(event.currentTarget)} onSelect={event => syncScroll(event.currentTarget)}
            onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}
            onPaste={event => {
              const paste = event.clipboardData.getData('text/plain').trim();
              if (onSplit && (paste.length > dailyPasteThreshold || /^[^\n]{1,36}\s\d{1,2}:\d{2}\r?\n/u.test(paste) || paste.split(/\r?\n/u).filter(line => line.trim()).length > 100)) {
                event.preventDefault(); onSplit(paste);
              } else if (/[\r\n]/u.test(paste)) {
                event.preventDefault(); void create(parseDailyLines(paste, today, date, projects));
              }
            }} />
        </div>
      </div>
      {!!text && (tokens.length > 0 || editTags) && <div className="daily-recognition">
        <span>识别为</span>
        {(item.date || item.time) && <button type="button" className="daily-tag time" onClick={() => setEditTags(!editTags)}>{item.date && dayLabel(item.date, today).split(' · ')[0]} {item.time}</button>}
        {item.important && <button type="button" className="daily-tag important" onClick={() => setEditTags(!editTags)}>★ 重点</button>}
        {item.kind === 'bug' && <button type="button" className="daily-tag" onClick={() => setEditTags(!editTags)}>bug</button>}
        {project && <button type="button" className="daily-tag project" onClick={() => setEditTags(!editTags)}>{project.name}</button>}
        <span className="daily-recognition-help"><kbd>↵</kbd> 添加 · 点标签修改</span>
      </div>}
      {!!text && editTags && <DailyFields item={item} projects={projects} today={today} kind onChange={changes => setPatch({ ...patch, ...changes })} />}
    </form>
    {error && <p role="alert">{error}</p>}
    <p className="daily-hint">时间如 <code>3点</code>、<code>明天 10:30</code>，<code>!</code> 标重点，<code>bug：</code> 记 bug，<code>#项目</code> 归属。
      {onSplit && <>粘贴长段文字后先预览。{text.trim() && <button type="button" onClick={() => onSplit(text)}>拆分粘贴内容</button>}</>}
    </p>
  </>;
}
