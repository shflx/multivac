import { useEffect, useRef, useState } from 'react';
import { dailyDate, type DailyConvert, type DailyItem } from '@multivac/contracts';
import { convertDailyBug } from './daily-api.js';
import { ProjectSelect } from './daily-tags.js';
import { dayLabel, groupDaily, type DailyProject } from './daily-view.js';

function ConvertPanel({ bug, projects, onClose, onConverted }: {
  bug: DailyItem; projects: readonly DailyProject[]; onClose: () => void; onConverted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const command = useRef<DailyConvert | null>(null);
  const [projectId, setProjectId] = useState(projects.some(project => project.projectId === bug.projectId) ? bug.projectId : null);
  const [title, setTitle] = useState(bug.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  const source = bug.source ?? { label: '自己记录', quote: bug.title };

  async function create() {
    if (!projectId || !title.trim() || busy) return;
    const previous = command.current;
    const next = previous?.projectId === projectId && previous.title === title.trim() ? previous
      : { commandId: crypto.randomUUID(), id: bug.id, revision: bug.revision, title: title.trim(), projectId };
    command.current = next;
    setBusy(true); setError('');
    try { await convertDailyBug(next); onConverted(); }
    catch (error) { setError(error instanceof Error ? error.message : '创建结果未确认。'); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="daily-dialog daily-convert" aria-labelledby="daily-convert-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <header><h2 id="daily-convert-title">转成任务</h2></header>
      <div className="daily-convert-fields">
        <fieldset disabled={busy}>
          <label>项目<ProjectSelect projects={projects} value={projectId} onChange={setProjectId} empty="选择项目" /></label>
          <label>标题<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} required /></label>
        </fieldset>
        <div>说明<div className="daily-convert-description">{bug.title}<br />来源：{source.label} · {bug.createdAt}<br />原话：{source.quote}</div></div>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer><small>创建后不自动启动</small><button type="button" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="daily-primary" disabled={busy || !projectId || !title.trim()}>创建任务</button></footer>
    </form>
  </dialog>;
}

export function DailyBugs({ items, projects, today, zone, active, onChange }: {
  items: DailyItem[]; projects: readonly DailyProject[]; today: string; zone: string; active: boolean; onChange: () => void;
}) {
  const [selected, setSelected] = useState<DailyItem | null>(null);
  const groups = groupDaily([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), item =>
    projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const order = [...projects.map(project => project.projectId), null];
  const formatTime = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });

  return <aside className="daily-bugs" aria-label="bug 收集">
    <header><h2>bug 收集</h2><span>{items.length} · 跨天积累</span></header>
    <div className="daily-bug-list">
      {!items.length && <p className="daily-hint">输入 <code>bug：</code> 收集问题。</p>}
      {order.map(projectId => {
        const rows = groups.get(projectId);
        if (!rows?.length) return null;
        const name = projects.find(project => project.projectId === projectId)?.name ?? '未归属';
        return <section key={projectId ?? 'unassigned'} aria-label={name}>
          <h3 className="daily-group">{name} <small>{rows.length}</small></h3>
          {rows.map(bug => {
            const at = new Date(bug.createdAt);
            const day = dayLabel(dailyDate(at, zone), today, false).split(' · ')[0];
            return <article className="daily-bug" key={bug.id}>
              <div>{bug.title}</div>
              {bug.source && <blockquote className="daily-quote">{bug.source.quote}</blockquote>}
              <div className="daily-bug-meta">
                {bug.source ? <span className="daily-tag source">{bug.source.label}</span> : <span>自己记录</span>}
                <time dateTime={bug.createdAt}>{day} {formatTime.format(at)}</time>
                <button type="button" onClick={() => setSelected(bug)}>{projectId ? '转成任务' : '选择项目'}</button>
              </div>
            </article>;
          })}
        </section>;
      })}
    </div>
    {active && selected && <ConvertPanel key={selected.id} bug={selected} projects={projects} onClose={() => setSelected(null)}
      onConverted={() => { setSelected(null); onChange(); }} />}
  </aside>;
}
