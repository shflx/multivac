import type { DailyDraft } from '@multivac/contracts';
import type { DailyProject } from './daily-view.js';

export function ProjectSelect({ projects, value, onChange, empty = '未归属' }: {
  projects: readonly DailyProject[]; value: string | null; onChange: (id: string | null) => void; empty?: string;
}) {
  return <select aria-label="项目" value={value ?? ''} onChange={event => onChange(event.target.value || null)}>
    <option value="">{empty}</option>
    {projects.map(project => <option key={project.projectId} value={project.projectId}>{project.name}</option>)}
  </select>;
}

export function DailyFields({ item, projects, today, onChange, kind = false }: {
  item: DailyDraft; projects: readonly DailyProject[]; today: string; onChange: (patch: Partial<DailyDraft>) => void; kind?: boolean;
}) {
  return <div className="daily-fields">
    {kind && <label>类型<select value={item.kind} onChange={event => onChange({ kind: event.target.value === 'bug' ? 'bug' : 'item' })}>
      <option value="item">事项</option><option value="bug">bug</option>
    </select></label>}
    <label>日期<input type="date" value={item.date ?? ''} onChange={event => onChange({ date: event.target.value || null })} /></label>
    <label>时间<input type="time" value={item.time ?? ''} onChange={event => onChange({ time: event.target.value || null })} /></label>
    <label>截止日期<input type="date" disabled={!item.deadline} value={item.deadline?.date ?? item.date ?? today}
      onChange={event => { if (event.target.value && item.deadline) onChange({ deadline: { ...item.deadline, date: event.target.value } }); }} /></label>
    <label>截止时间<input type="time" value={item.deadline?.time ?? ''} onChange={event => onChange({ deadline: event.target.value
      ? { date: item.deadline?.date ?? item.date ?? today, time: event.target.value } : null })} /></label>
    <label>项目<ProjectSelect projects={projects} value={item.projectId} onChange={projectId => onChange({ projectId })} /></label>
    <label className="daily-important-field"><input type="checkbox" checked={item.important} onChange={event => onChange({ important: event.target.checked })} />重点</label>
  </div>;
}
