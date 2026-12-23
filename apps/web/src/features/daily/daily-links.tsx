import type { ReactNode } from 'react';
import { CircleHelp, ListChecks, LoaderCircle, MessageCircle, SquareTerminal } from 'lucide-react';
import type { DailyWork } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
import { sortWork, workId, workKindLabel, workState, type WorkState } from './daily-view.js';

export type OpenWork = (work: DailyWork) => void;
const icons = { session: MessageCircle, terminal: SquareTerminal, task: ListChecks };

export function WorkIcon({ work, labelled }: { work: DailyWork; labelled?: boolean }) {
  const Icon = icons[work.type];
  return labelled ? <Icon role="img" aria-label={workKindLabel[work.type]} /> : <Icon aria-hidden="true" />;
}

export const openWorkLabel = (work: DailyWork) =>
  work.openable ? `打开${workKindLabel[work.type]}「${work.title}」` : work.title;

/** 每种状态的图形和文字都不同，不只靠颜色区分；quiet 用于不该抢注意力的地方。 */
export function StateBadge({ state, quiet, children }: { state: WorkState; quiet?: boolean; children: ReactNode }) {
  return <span className={`daily-state ${state}${quiet ? ' quiet' : ''}`}>
    {state === 'run' ? <LoaderCircle className="spin" aria-hidden="true" />
      : state === 'unknown' ? <CircleHelp aria-hidden="true" /> : <i aria-hidden="true" />}
    {children}
  </span>;
}

/** 只有一个关联时的进展。右侧状态按钮已是键盘入口，这里只补充鼠标点击，不重复占用焦点。 */
export function WorkRecap({ work, onOpen }: { work: DailyWork; onOpen: OpenWork }) {
  const content = <>
    <WorkIcon work={work} labelled />
    {work.progress ? `${work.running === null ? '上次：' : ''}${work.progress}` : work.title}
  </>;
  if (!work.openable) return <span className="daily-recap single">{content}</span>;
  return <Tooltip content={openWorkLabel(work)}>
    <button type="button" tabIndex={-1} className="daily-recap single" onClick={() => onOpen(work)}>{content}</button>
  </Tooltip>;
}

export function WorkRow({ work, quiet, onOpen, children }: {
  work: DailyWork; quiet?: boolean; onOpen: OpenWork; children: ReactNode;
}) {
  return <div className="daily-link-row">
    <button type="button" className="daily-link-open" disabled={!work.openable} onClick={() => onOpen(work)}>
      <WorkIcon work={work} />
      <small>{workKindLabel[work.type]}</small>
      <span className="daily-recap">{work.title}</span>
    </button>
    <StateBadge state={workState(work)} quiet={!!quiet}>{work.label}</StateBadge>
    {children}
  </div>;
}

/** 逐项展开：最需要处理的排在前面，每项给出进展并可移出。 */
export function WorkList({ links, busy, onOpen, onUnlink }: {
  links: readonly DailyWork[]; busy: boolean; onOpen: OpenWork; onUnlink: (work: DailyWork) => void;
}) {
  return <div className="daily-ongoing-links">
    {sortWork(links).map(work => <WorkRow key={workId(work)} work={work} onOpen={onOpen}>
      <button type="button" className="daily-text-action" aria-label={`移出 ${work.title}`} disabled={busy} onClick={() => onUnlink(work)}>移出</button>
      {work.progress && <p>{work.progress}</p>}
    </WorkRow>)}
  </div>;
}
