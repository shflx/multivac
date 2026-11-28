import { useEffect, useRef, useState } from 'react';
import { dailyDate, type DailyConvert, type DailyItem } from '@multivac/contracts';
import { convertDailyDevelopment } from './daily-api.js';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { ProjectSelect } from './daily-tags.js';
import { dayLabel, groupDaily, type DailyProject } from './daily-view.js';

function ConvertPanel({ item, projects, onClose, onConverted }: {
  item: DailyItem; projects: readonly DailyProject[]; onClose: () => void; onConverted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const command = useRef<DailyConvert | null>(null);
  const [projectId, setProjectId] = useState(projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const [title, setTitle] = useState(item.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  const quote = item.source?.quote;

  async function create() {
    if (!projectId || !title.trim() || busy) return;
    const previous = command.current;
    const next = previous?.projectId === projectId && previous.title === title.trim() ? previous
      : { commandId: crypto.randomUUID(), id: item.id, revision: item.revision, title: title.trim(), projectId };
    command.current = next;
    setBusy(true); setError('');
    try { await convertDailyDevelopment(next); onConverted(); }
    catch (error) { setError(error instanceof Error ? error.message : '创建结果未确认。'); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="daily-dialog daily-convert" aria-labelledby="daily-convert-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <header><h2 id="daily-convert-title">转成任务</h2></header>
      <div className="daily-convert-fields">
        <fieldset disabled={busy}>
          <div className="daily-select-field"><span>项目</span><ProjectSelect projects={projects} value={projectId} onChange={setProjectId} empty="选择项目" disabled={busy} /></div>
          <label>标题<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} required /></label>
        </fieldset>
        <div>说明<div className="daily-convert-description">{item.title}{quote && quote !== item.title && `\n\n原话：${quote}`}</div></div>
        {!!item.images?.length && <div className="daily-convert-images">
          <span>附带图片（将同步带入任务）</span>
          <DailyItemImages images={item.images} portalRoot={dialog.current} />
        </div>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer><small>创建后不自动启动</small><button type="button" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="daily-primary" disabled={busy || !projectId || !title.trim()}>创建任务</button></footer>
    </form>
  </dialog>;
}

export function DailyDevelopment({ loaded, items, projects, today, zone, active, onOpenSession, openingSession, onChange }: {
  loaded: boolean; items: DailyItem[]; projects: readonly DailyProject[]; today: string; zone: string; active: boolean; onChange: () => void;
  onOpenSession: (item: DailyItem) => void; openingSession: boolean;
}) {
  const [selected, setSelected] = useState<DailyItem | null>(null);
  const groups = groupDaily([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), item =>
    projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const order = [...projects.map(project => project.projectId), null];
  const formatTime = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });

  return <aside className="daily-developments" aria-label="开发事项">
    <header><h2>开发事项</h2>{loaded && <span className="daily-development-count">{items.length}</span>}</header>
    <div className="daily-development-list">
      {loaded && !items.length && <p className="daily-empty">暂无开发事项，输入 <code>dev:</code> 即可记录</p>}
      {order.map(projectId => {
        const rows = groups.get(projectId);
        if (!rows?.length) return null;
        const name = projects.find(project => project.projectId === projectId)?.name ?? '未归属';
        return <section key={projectId ?? 'unassigned'} aria-label={name}>
          <h3 className="daily-group">{name} <small>{rows.length}</small></h3>
          {rows.map(item => {
            const at = new Date(item.createdAt);
            const day = dayLabel(dailyDate(at, zone), today, false).split(' · ')[0];
            return <article className="daily-development" key={item.id}>
              <div className="daily-development-title">{item.title}</div>
              {!!item.images?.length && <DailyItemImages images={item.images} />}
              <div className="daily-development-meta">
                <time dateTime={item.createdAt}>{day} {formatTime.format(at)}</time>
                <div className="daily-development-actions">
                  <button type="button" disabled={openingSession} onClick={() => onOpenSession(item)}>{item.sessionId ? '打开会话' : '新建会话'}</button>
                  <button type="button" onClick={() => setSelected(item)}>转成任务</button>
                </div>
              </div>
            </article>;
          })}
        </section>;
      })}
    </div>
    {active && selected && <ConvertPanel key={selected.id} item={selected} projects={projects} onClose={() => setSelected(null)}
      onConverted={() => { setSelected(null); onChange(); }} />}
  </aside>;
}
