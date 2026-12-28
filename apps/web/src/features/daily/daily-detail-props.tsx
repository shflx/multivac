import { useEffect, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, Clock, Flag, Folder, X } from 'lucide-react';
import type { DailyDraft } from '@multivac/contracts';
import { dayLabel, type DailyProject } from './daily-view.js';

type PropKey = 'date' | 'time' | 'project';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const;
const COMMON_TIMES = [
  '09:00', '10:00', '11:00',
  '12:00', '14:00', '15:00',
  '16:00', '17:00', '18:00',
  '20:00', '21:00', '22:00',
] as const;

/** 解析宽松时间输入（如 14:30、9:30、930、1430、14.30、14：30），无效返回 null。 */
export function parseLooseTime(raw: string): string | null {
  const normalized = raw.trim().replace(/[：.]/g, ':');
  const colon = /^(\d{1,2}):(\d{2})$/.exec(normalized);
  if (colon) {
    const hour = Number(colon[1]);
    const minute = Number(colon[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
    return null;
  }
  const digits = /^(\d{3,4})$/.exec(normalized);
  if (digits) {
    const padded = digits[1]!.padStart(4, '0');
    const hour = Number(padded.slice(0, 2));
    const minute = Number(padded.slice(2));
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }
  return null;
}

function formatDatePill(date: string, today: string): string {
  const full = dayLabel(date, today, false);
  return full.includes(' · ') ? full.split(' · ')[0]! : date.slice(5);
}

function formatIsoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function MiniCalendar({ value, today, onSelect }: {
  value: string | null; today: string; onSelect: (date: string) => void;
}) {
  const anchor = value ?? today;
  const [initYear, initMonth] = anchor.split('-').map(Number);
  const [year, setYear] = useState(initYear!);
  const [month, setMonth] = useState(initMonth! - 1);

  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const startDate = new Date(year, month, 1 - startOffset);

  const days = Array.from({ length: 42 }, (_, index) => {
    const current = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + index);
    return {
      iso: formatIsoDate(current),
      day: current.getDate(),
      outside: current.getMonth() !== month,
    };
  });

  function shiftMonth(step: number) {
    const next = new Date(year, month + step, 1);
    setYear(next.getFullYear());
    setMonth(next.getMonth());
  }

  return <div className="daily-mini-cal" role="group" aria-label="选择日期">
    <div className="daily-mini-cal-head">
      <span className="daily-mini-cal-title">{year} 年 {month + 1} 月</span>
      <div className="daily-mini-cal-nav">
        <button type="button" aria-label="上个月" onClick={() => shiftMonth(-1)}>
          <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
        </button>
        <button type="button" aria-label="下个月" onClick={() => shiftMonth(1)}>
          <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
    <div className="daily-mini-cal-grid">
      {WEEKDAYS.map(weekday => <span key={weekday} className="daily-mini-cal-dow">{weekday}</span>)}
      {days.map(entry => <button
        key={entry.iso}
        type="button"
        aria-label={entry.iso}
        aria-pressed={entry.iso === value}
        className={`daily-mini-cal-day${entry.outside ? ' outside' : ''}${entry.iso === today ? ' today' : ''}${entry.iso === value ? ' selected' : ''}`}
        onClick={() => onSelect(entry.iso)}
      >
        {entry.day}
      </button>)}
    </div>
  </div>;
}

function TimePicker({ value, onSelect }: {
  value: string | null; onSelect: (time: string | null) => void;
}) {
  const [text, setText] = useState(value ?? '');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  function submitText() {
    if (!text.trim()) {
      onSelect(null);
      return;
    }
    const parsed = parseLooseTime(text);
    if (parsed) onSelect(parsed);
  }

  return <div className="daily-time-picker" role="group" aria-label="选择时间">
    <input
      ref={inputRef}
      type="text"
      className="daily-time-picker-input"
      aria-label="输入时间"
      placeholder="如 14:30 或 930"
      value={text}
      onChange={event => setText(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          submitText();
        }
      }}
    />
    <div className="daily-time-picker-list">
      {COMMON_TIMES.map(slot => <button
        key={slot}
        type="button"
        className={`daily-time-picker-opt${value === slot ? ' selected' : ''}`}
        onClick={() => onSelect(slot)}
      >
        {slot}
      </button>)}
    </div>
  </div>;
}

/** 事项详情弹窗的胶囊属性栏：只提供日期、时间、项目三项；已有历史截止时间时仅展示可清除标签。 */
export function DailyDetailProps({ draft, today, projects, projectNames, disabled, openPopover, onOpenPopover, onChange }: {
  draft: DailyDraft;
  today: string;
  projects: readonly DailyProject[];
  projectNames: readonly DailyProject[];
  disabled: boolean;
  openPopover: PropKey | null;
  onOpenPopover: (next: PropKey | null) => void;
  onChange: (patch: Partial<DailyDraft>) => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const project = projectNames.find(entry => entry.projectId === draft.projectId) ?? null;

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !barRef.current?.contains(event.target)) {
        onOpenPopover(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [openPopover, onOpenPopover]);

  const toggle = (key: PropKey) => {
    if (disabled) return;
    onOpenPopover(openPopover === key ? null : key);
  };

  return <div ref={barRef} className="daily-detail-props">
    {/* 日期胶囊 */}
    <div className="daily-prop-wrap">
      <div className={`daily-prop-pill${draft.date ? ' set' : ''}${openPopover === 'date' ? ' active' : ''}`}>
        <button type="button" className="daily-prop-trigger" aria-label={draft.date ? `日期：${formatDatePill(draft.date, today)}` : '设置日期'}
          aria-expanded={openPopover === 'date'} disabled={disabled} onClick={() => toggle('date')}>
          <Calendar aria-hidden="true" />
          <span>{draft.date ? formatDatePill(draft.date, today) : '+ 日期'}</span>
        </button>
        {draft.date && <button type="button" className="daily-prop-clear" aria-label="清除日期" disabled={disabled}
          onClick={() => { onChange({ date: null }); onOpenPopover(null); }}>
          <X aria-hidden="true" />
        </button>}
      </div>
      {openPopover === 'date' && <div className="daily-prop-popover">
        <MiniCalendar value={draft.date} today={today} onSelect={date => { onChange({ date }); onOpenPopover(null); }} />
      </div>}
    </div>

    {/* 时间胶囊 */}
    <div className="daily-prop-wrap">
      <div className={`daily-prop-pill${draft.time ? ' set' : ''}${openPopover === 'time' ? ' active' : ''}`}>
        <button type="button" className="daily-prop-trigger" aria-label={draft.time ? `时间：${draft.time}` : '设置时间'}
          aria-expanded={openPopover === 'time'} disabled={disabled} onClick={() => toggle('time')}>
          <Clock aria-hidden="true" />
          <span>{draft.time ?? '+ 时间'}</span>
        </button>
        {draft.time && <button type="button" className="daily-prop-clear" aria-label="清除时间" disabled={disabled}
          onClick={() => { onChange({ time: null }); onOpenPopover(null); }}>
          <X aria-hidden="true" />
        </button>}
      </div>
      {openPopover === 'time' && <div className="daily-prop-popover">
        <TimePicker value={draft.time} onSelect={time => { onChange({ time }); onOpenPopover(null); }} />
      </div>}
    </div>

    {/* 项目胶囊 */}
    <div className="daily-prop-wrap">
      <div className={`daily-prop-pill project${project ? ' set' : ''}${openPopover === 'project' ? ' active' : ''}`}>
        <button type="button" className="daily-prop-trigger" aria-label={project ? `项目：${project.name}` : '设置项目'}
          aria-expanded={openPopover === 'project'} disabled={disabled} onClick={() => toggle('project')}>
          <Folder aria-hidden="true" />
          <span>{project ? project.name : '+ 项目'}</span>
        </button>
        {draft.projectId && <button type="button" className="daily-prop-clear" aria-label="清除项目" disabled={disabled}
          onClick={() => { onChange({ projectId: null }); onOpenPopover(null); }}>
          <X aria-hidden="true" />
        </button>}
      </div>
      {openPopover === 'project' && <div className="daily-prop-popover daily-prop-project-popover" role="listbox" aria-label="项目">
        <button type="button" role="option" aria-selected={draft.projectId === null}
          className={`daily-prop-opt${draft.projectId === null ? ' selected' : ''}`}
          onClick={() => { onChange({ projectId: null }); onOpenPopover(null); }}>
          未归属
        </button>
        {projects.map(entry => <button
          key={entry.projectId}
          type="button"
          role="option"
          aria-selected={draft.projectId === entry.projectId}
          className={`daily-prop-opt${draft.projectId === entry.projectId ? ' selected' : ''}`}
          onClick={() => { onChange({ projectId: entry.projectId }); onOpenPopover(null); }}
        >
          {entry.name}
        </button>)}
      </div>}
    </div>

    {/* 历史/AI 分析带出的截止时间：仅在已有值时展示可清除标签，平时不出现 */}
    {draft.deadline && <div className="daily-prop-wrap">
      <div className="daily-prop-pill deadline set">
        <span className="daily-prop-readonly">
          <Flag aria-hidden="true" />
          <span>{draft.deadline.date !== (draft.date ?? today) ? `${draft.deadline.date.slice(5)} ` : ''}{draft.deadline.time} 前</span>
        </span>
        <button type="button" className="daily-prop-clear" aria-label="清除截止时间" disabled={disabled}
          onClick={() => onChange({ deadline: null })}>
          <X aria-hidden="true" />
        </button>
      </div>
    </div>}
  </div>;
}
