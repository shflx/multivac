import type { ReactNode } from 'react';
import { Folder, Star, Tag } from 'lucide-react';
import type { DailyDraft } from '@multivac/contracts';
import { TaskFilter } from '../tasks/task-filter.js';
import type { DailyProject } from './daily-view.js';

export function ProjectSelect({ projects, value, onChange, empty = '未归属', portal = false, disabled = false }: {
  projects: readonly DailyProject[]; value: string | null; onChange: (id: string | null) => void;
  empty?: string; portal?: boolean; disabled?: boolean;
}) {
  return <TaskFilter label="项目" name="项目" icon={Folder} appearance="field" className="compact-select"
    portal={portal} disabled={disabled} value={value ?? ''} options={[
      { id: '', label: empty },
      ...projects.map(project => ({ id: project.projectId, label: project.name })),
    ]} onChange={projectId => onChange(projectId || null)} />;
}

export function DailyFields({ item, projects, today, onChange, kind = false, showImportant = true, actions, deadlineReview }: {
  item: DailyDraft; projects: readonly DailyProject[]; today: string; onChange: (patch: Partial<DailyDraft>) => void; kind?: boolean; showImportant?: boolean; actions?: ReactNode;
  deadlineReview?: { date: string; time: string; onChange: (date: string, time: string) => void } | null;
}) {
  return <div className="daily-fields">
    <div className="daily-fields-grid">
      {kind && <div className="daily-select-field">
        <span>类型</span>
        <TaskFilter label="类型" name="类型" icon={Tag} appearance="field" className="compact-select" portal
          value={item.kind} options={[
            { id: 'item', label: '事项' },
            { id: 'bug', label: '开发事项' },
          ]} onChange={value => onChange({ kind: value === 'bug' ? 'bug' : 'item' })} />
      </div>}
      <label>日期<input type="date" value={item.date ?? ''} onChange={event => onChange({ date: event.target.value || null })} /></label>
      <label>时间<input type="time" value={item.time ?? ''} onChange={event => onChange({ time: event.target.value || null })} /></label>
      <div className="daily-select-field daily-project-field">
        <span>项目</span>
        <ProjectSelect projects={projects} value={item.projectId} onChange={projectId => onChange({ projectId })} portal />
      </div>
      <label>截止日期<input type="date" disabled={!item.deadline && !deadlineReview} value={deadlineReview?.date ?? item.deadline?.date ?? item.date ?? today}
        onChange={event => {
          if (deadlineReview) deadlineReview.onChange(event.target.value, deadlineReview.time);
          else if (event.target.value && item.deadline) onChange({ deadline: { ...item.deadline, date: event.target.value } });
        }} /></label>
      <label>截止时间<input type="time" value={deadlineReview?.time ?? item.deadline?.time ?? ''} onChange={event => {
        if (deadlineReview) deadlineReview.onChange(deadlineReview.date, event.target.value);
        else onChange({ deadline: event.target.value ? { date: item.deadline?.date ?? item.date ?? today, time: event.target.value } : null });
      }} /></label>
      {showImportant && <div className="daily-select-field">
        <span>标记</span>
        <button type="button" className="daily-important-field" aria-pressed={item.important}
          onClick={() => onChange({ important: !item.important })}><Star size={13} strokeWidth={1.8} aria-hidden="true" />重点</button>
      </div>}
    </div>
    {actions && <div className="daily-fields-footer">
      <div className="daily-inline-actions">{actions}</div>
    </div>}
  </div>;
}
