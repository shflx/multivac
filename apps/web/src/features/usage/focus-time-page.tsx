import { useMemo, useState } from 'react';
import { Clock, LoaderCircle } from 'lucide-react';
import { SettingsCard } from '../../components/settings-card.js';
import { Tooltip } from '../../components/tooltip.js';
import { formatMinutes, PHASE_LABELS } from '../focus-cycle/focus-clock.js';
import { dayMinutes, type DayMinutes, type FocusDay } from '../focus-cycle/focus-time-store.js';
import { useFocusTime } from '../focus-cycle/use-focus-time.js';
import { clockText, dayName, dayTicks, dayTitle } from './focus-time-format.js';
import { Metric, moveFocus, StatisticsError } from './usage-parts.js';

export const FOCUS_TIME_DAYS = [7, 30] as const;
export type FocusTimeDays = (typeof FOCUS_TIME_DAYS)[number];

const LEGEND = ['focus', 'harvest', 'rest'] as const;
/** 近 30 天只标五个日期，避免刻度拥挤。 */
const MONTH_AXIS = [0, 7, 14, 22, 29];

interface DayView { day: FocusDay; minutes: DayMinutes; today: boolean; recorded: boolean; empty: string | null }

function BigDuration({ minutes }: { minutes: number }) {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return <>{hours > 0 && <>{hours}<small>小时</small></>}{(rest > 0 || hours === 0) && <>{rest}<small>分</small></>}</>;
}

export function FocusTimePage({ active, days, selected, onSelect }: {
  active: boolean; days: FocusTimeDays; selected: string | null; onSelect: (date: string | null) => void;
}) {
  const { view, retry } = useFocusTime(active);
  if (view.status === 'loading') return <div className="management-page-state loading-reveal" role="status"><LoaderCircle className="spin" aria-hidden="true" /><p>正在读取流动时间</p></div>;
  if (view.status === 'denied') return <StatisticsError>流动时间仅限在本机桌面查看。</StatisticsError>;
  if (view.status === 'error') return <StatisticsError onRetry={retry}>流动时间读取失败，请重试</StatisticsError>;

  const { data, now } = view;
  const error = view.status === 'stale' && <StatisticsError onRetry={retry}>更新失败，显示上次读取的数据。</StatisticsError>;
  if (data.trackingStartedAt >= data.daily.at(-1)!.from && data.daily.every(day => day.segments.length === 0)) {
    return <>{error}<div className="management-page-state"><Clock strokeWidth={1.75} aria-hidden="true" /><h2>还没有流动时间</h2>
      <p>从现在开始，专注循环倒计时走过的时间会记在这里。<br />之前的时间无法补回。</p></div></>;
  }

  const range = data.daily.slice(-days).map((day, index): DayView => {
    const today = index === days - 1, recorded = day.until > data.trackingStartedAt;
    const empty = !recorded ? '尚未开始记录' : day.segments.length > 0 ? null : today ? '今天还没有记录' : '没有记录';
    return { day, minutes: dayMinutes(day), today, recorded, empty };
  });
  const today = range.at(-1)!;
  const shown = range.find(({ day }) => day.date === selected) ?? today;
  const sum = (key: 'flow' | 'rest') => range.reduce((total, { minutes }) => total + minutes[key], 0);
  // 今天还没过完，不参与日均的分子和分母。
  const flowDays = range.slice(0, -1).filter(({ minutes }) => minutes.flow > 0);
  const average = flowDays.length ? Math.floor(flowDays.reduce((total, { minutes }) => total + minutes.flow, 0) / flowDays.length) : null;
  const firstDay = range.find(({ day, recorded }) => recorded && day.from <= data.trackingStartedAt);

  return <>
    {error}
    <section className="usage-summary time-summary" aria-label="流动时间总览">
      <Metric label="今日" amount={<BigDuration minutes={today.minutes.flow} />} note={today.empty
        ?? <span><span className="time-part">专注 {formatMinutes(today.minutes.focus)}</span> · <span className="time-part">{PHASE_LABELS.harvest} {formatMinutes(today.minutes.harvest)}</span></span>} />
      <Metric label="日均" amount={average === null ? '—' : <BigDuration minutes={average} />}
        note={average === null ? '今天之前暂无流动时间' : `按今天之前有流动时间的 ${flowDays.length} 天计算`} />
      <Metric label="合计" amount={<BigDuration minutes={sum('flow')} />} note={`近 ${days} 天`} />
      <Metric label="休息" amount={<BigDuration minutes={sum('rest')} />} note={`近 ${days} 天，不计入合计`} />
    </section>
    <SettingsCard title="每日流动时间" description={`${firstDay ? `从 ${dayName(firstDay.day.date)}开始记录。` : ''}选择日期查看当天时段。`}
      info={`流动时间是专注和${PHASE_LABELS.harvest}倒计时走过的时间，为估计值。到点后的停留和关闭循环的时间不计入。休息单独统计。`}>
      <div className="usage-chart time-chart">
        <DailyFlow range={range} shown={shown} onSelect={date => onSelect(date === today.day.date ? null : date)} />
        <div className="usage-day-detail">
          <div className="usage-day-total" aria-live="polite"><strong>{dayTitle(shown.day.date, shown.today)}</strong><span>{shown.empty ?? formatMinutes(shown.minutes.flow)}</span></div>
          <ul className="usage-legend">{LEGEND.map(phase => <li key={phase} className={phase}><i className={phase} />
            <span>{PHASE_LABELS[phase]} <b>{shown.recorded ? formatMinutes(shown.minutes[phase]) : '—'}</b></span></li>)}</ul>
        </div>
        <DayStrip key={shown.day.date} day={shown.day} timeZone={data.timeZone} title={dayTitle(shown.day.date, shown.today)} now={shown.today ? now : null} />
      </div>
    </SettingsCard>
  </>;
}

/** 每日柱：专注在下、调度在上；悬停只提示，点击或方向键才换日。 */
function DailyFlow({ range, shown, onSelect }: { range: DayView[]; shown: DayView; onSelect: (date: string) => void }) {
  const peak = Math.max(...range.map(({ minutes }) => minutes.flow));
  // 上限取 1 小时或 4 小时的整数倍，四等分刻度都是整数。
  const top = peak <= 60 ? 60 : Math.ceil(peak / 240) * 240;
  const axis = range.length > 7 ? MONTH_AXIS : range.map((_, index) => index);

  return <>
    <div className="usage-plot">
      <div className="usage-chart-scale" aria-hidden="true">{[1, .75, .5, .25, 0].map(ratio => <span key={ratio}>
        {ratio === 0 ? '0' : top === 60 ? `${60 * ratio} 分` : `${top / 60 * ratio} 小时`}</span>)}</div>
      <div className="usage-chart-bars" role="group" aria-label="每日流动时间" onKeyDown={event => moveFocus(event, false)?.click()}>
        {range.map(({ day, minutes, today, empty }) => {
          const title = `${dayTitle(day.date, today)} · ${empty
            ?? `${formatMinutes(minutes.flow)}（专注 ${formatMinutes(minutes.focus)}，${PHASE_LABELS.harvest} ${formatMinutes(minutes.harvest)}）`}`;
          const current = day.date === shown.day.date;
          return <Tooltip key={day.date} content={title}>
            <button type="button" className="usage-bar" aria-label={title} aria-pressed={current} tabIndex={current ? 0 : -1} onClick={() => onSelect(day.date)}>
              {minutes.flow > 0 && <span className="usage-bar-stack" style={{ height: `${minutes.flow / top * 100}%` }} aria-hidden="true">
                <i className="focus" style={{ flexGrow: minutes.focus }} /><i className="harvest" style={{ flexGrow: minutes.harvest }} />
              </span>}
            </button>
          </Tooltip>;
        })}
      </div>
    </div>
    <div className={`time-chart-axis${range.length > 7 ? '' : ' week'}`} aria-hidden="true">{axis.map(index => {
      const { day, today } = range[index]!;
      return <span key={day.date} className={day.date === shown.day.date ? 'selected' : ''} style={{ left: `${(index + .5) / range.length * 100}%` }}>
        {today ? '今天' : day.date.slice(5).split('-').map(Number).join('/')}</span>;
    })}</div>
  </>;
}

/** 当天时段条：位置按这一天的实际长度，夏令时切换日为 23 或 25 小时。 */
function DayStrip({ day, timeZone, title, now }: { day: FocusDay; timeZone: string; title: string; now: number | null }) {
  const { from, until, segments } = day;
  const [focused, setFocused] = useState(0);
  const ticks = useMemo(() => dayTicks(from, until, timeZone), [from, until, timeZone]);
  const left = (time: number) => `${(time - from) / (until - from) * 100}%`;

  return <div className="time-strip">
    <div className="time-strip-track" role="group" aria-label={`${title}的时段`} onKeyDown={event => { moveFocus(event, false); }}>
      {ticks.slice(1, -1).map(tick => <span key={tick.at} className="time-strip-line" style={{ left: left(tick.at) }} />)}
      {segments.map(({ phase, startedAt, endedAt }, index) => {
        const minutes = Math.floor((endedAt - startedAt) / 60_000);
        const text = `${clockText(startedAt, day, timeZone)}–${clockText(endedAt, day, timeZone)} · ${PHASE_LABELS[phase]} ${minutes ? formatMinutes(minutes) : '不足 1 分'}`;
        return <Tooltip key={startedAt} content={text} side="top" delay={0}>
          <button type="button" className={phase} style={{ left: left(startedAt), width: `${(endedAt - startedAt) / (until - from) * 100}%` }} aria-label={text}
            tabIndex={index === Math.min(focused, segments.length - 1) ? 0 : -1} onFocus={() => setFocused(index)}><i className={phase} /></button>
        </Tooltip>;
      })}
      {now !== null && <div className="time-strip-now" style={{ left: left(Math.min(now, until)) }} aria-hidden="true"><span>现在</span></div>}
    </div>
    <div className="time-strip-axis" aria-hidden="true">{ticks.map(tick => <span key={tick.at} className={tick.minor ? 'minor' : ''} style={{ left: left(tick.at) }}>{tick.label}</span>)}</div>
  </div>;
}
