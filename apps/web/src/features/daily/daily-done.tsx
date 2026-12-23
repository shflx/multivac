import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { dailyDate, type DailyItem, type DailyWork } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
import { openWorkLabel, StateBadge, WorkIcon, type OpenWork } from './daily-links.js';
import { dayLabel, groupDaily, workId, workSummary } from './daily-view.js';

/** 做完的事只留一句已有的进展。单个关联直接打开，多个展开后挑选；没有文字时不编造结果。 */
export function DoneResult({ links, result, onOpen }: { links: readonly DailyWork[]; result?: string | undefined; onOpen: OpenWork }) {
  const [open, setOpen] = useState(false);
  const first = links[0];
  if (!first) return null;
  const many = links.length > 1;
  return <div className="daily-done-links">
    <Tooltip content={many ? `查看${workSummary(links)}` : openWorkLabel(first)}><button type="button" className="daily-done-result"
      {...(many ? { 'aria-expanded': open } : { disabled: !first.openable })} onClick={() => many ? setOpen(!open) : onOpen(first)}>
      {many ? <ChevronRight aria-hidden="true" /> : <WorkIcon work={first} labelled />}
      <span>{result || '查看关联'}</span>
    </button></Tooltip>
    {links.some(work => work.running) && <StateBadge state="run" quiet>AI 处理中</StateBadge>}
    {open && many && <ul>{links.map(work => <li key={workId(work)}>
      <button type="button" className="daily-done-result" disabled={!work.openable} onClick={() => onOpen(work)}>
        <WorkIcon work={work} labelled /><span>{work.title}</span>
      </button>
    </li>)}</ul>}
  </div>;
}

export function DoneDays({ items, today, zone, row }: {
  items: readonly DailyItem[]; today: string; zone: string; row: (item: DailyItem) => ReactNode;
}) {
  return <>{[...groupDaily(items, item => dailyDate(new Date(item.completedAt!), zone))].map(([date, own]) =>
    <section className="daily-section" key={date}>
      <h3 className="daily-group">{dayLabel(date, today, false)} <small>{own.length}</small></h3>
      {own.map(item => row(item))}
    </section>)}</>;
}

/** 宽屏常驻右栏：默认最近 7 天，更早的按需续载。 */
export function DoneColumn({ items, hasMore, onMore, ...days }: {
  items: readonly DailyItem[] | undefined; hasMore: boolean; onMore: () => void;
  today: string; zone: string; row: (item: DailyItem) => ReactNode;
}) {
  return <aside className="daily-done-column" aria-label="已完成">
    <h2>已完成</h2>
    <div>
      {items && !items.length && <p>{hasMore ? '最近 7 天没有完成的事' : '完成的事会按天记在这里'}</p>}
      {items && <DoneDays items={items} {...days} />}
      {hasMore && <button type="button" className="daily-text-action daily-done-more" onClick={onMore}>查看更早</button>}
    </div>
  </aside>;
}
