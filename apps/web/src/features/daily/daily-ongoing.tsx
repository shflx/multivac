import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronRight, Hourglass } from 'lucide-react';
import type { DailyItem, DailyUnassignedPage, DailyWork } from '@multivac/contracts';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { Tooltip } from '../../components/tooltip.js';
import { openWorkLabel, StateBadge, WorkList, WorkRecap, WorkRow, type OpenWork } from './daily-links.js';
import { parkReason, sortDoing, summarizeWork, workId, workSummary } from './daily-view.js';
import { useDailyMenu } from './use-daily-menu.js';

type Target = DailyUnassignedPage['targets'][number];
export type OngoingActions = {
  park: (item: DailyItem, reason: string) => Promise<boolean>;
  resume: (item: DailyItem) => Promise<boolean>;
  open: OpenWork;
  unlink: (item: DailyItem, work: DailyWork) => Promise<boolean>;
  claim: (work: DailyWork, target: Target | null) => Promise<boolean>;
  ignore: (work: DailyWork) => Promise<boolean>;
};

/** 行内表单关闭后把焦点还给打开它的控件；控件已随列表更新消失时不强行移动。 */
function useReturnFocus(onClose: () => void) {
  const [opener] = useState(() => document.activeElement);
  const close = () => {
    onClose();
    requestAnimationFrame(() => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  return { close, onKeyDown };
}

export function FinishPanel({ running, onCancel, onConfirm }: { running: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { close, onKeyDown } = useReturnFocus(onCancel);
  const writable = useMobileWritable();
  return <div className="daily-ongoing-panel daily-finish" role="group" aria-label="确认完成" onKeyDown={onKeyDown}>
    {/* 手机不查询工作状态，读不到时也不能断言仍在处理。 */}
    <p><strong>{running ? 'AI 还在处理' : 'AI 可能还在处理'}</strong>标为完成后，它不会停止。</p>
    <button type="button" className="secondary-button compact" autoFocus onClick={close}>取消</button>
    <button type="button" className="primary-button compact" disabled={!writable} onClick={onConfirm}>仍标为完成</button>
  </div>;
}

function ParkForm({ busy, onPark, onCancel }: { busy: boolean; onPark: (reason: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const writable = useMobileWritable();
  const { close, onKeyDown } = useReturnFocus(onCancel);
  return <form className="daily-ongoing-panel daily-park" onKeyDown={onKeyDown}
    onSubmit={event => { event.preventDefault(); if (!busy && writable) onPark(parkReason(reason)); }}>
    <p><strong>现在推不动，稍后继续</strong>先收到下方，AI 正在处理的工作不会停，有新结果会标出来。</p>
    <input autoFocus aria-label="稍后继续的原因" placeholder="在等什么？选填，例如：后端接口" maxLength={60}
      value={reason} onChange={event => setReason(event.target.value)} />
    <button type="button" className="secondary-button compact" onClick={close}>取消</button>
    <button type="submit" className="primary-button compact" disabled={busy || !writable}>先收起</button>
  </form>;
}

function UnassignedRow({ work, groups, busy, actions }: {
  work: DailyWork; groups: readonly (readonly [string, readonly Target[]])[]; busy: boolean;
  actions: Pick<OngoingActions, 'open' | 'claim' | 'ignore'>;
}) {
  const { open, setOpen, area, trigger, menu, onKeyDown } = useDailyMenu<HTMLDivElement>();
  return <WorkRow work={work} quiet onOpen={actions.open}>
    <div ref={area} className="daily-claim" onKeyDown={onKeyDown}>
      <button type="button" className="daily-text-action" disabled={busy} onClick={() => void actions.claim(work, null)}>新建一件事</button>
      <button ref={trigger} type="button" className="daily-text-action" aria-expanded={open} disabled={busy || !groups.length}
        onClick={() => setOpen(!open)}>归入已有</button>
      <button type="button" className="daily-text-action" disabled={busy} onClick={() => void actions.ignore(work)}>忽略</button>
      {open && <div ref={menu} className="daily-claim-menu">
        {groups.map(([name, targets]) => <div role="group" aria-label={name} key={name}>
          <small>{name}</small>
          {targets.map(target => <button type="button" key={target.id} disabled={busy} onClick={() => {
            setOpen(false);
            void actions.claim(work, target);
          }}>{target.title}</button>)}
        </div>)}
      </div>}
    </div>
  </WorkRow>;
}

export type OngoingRowExtra = {
  onPark?: () => void;
  parkExpanded?: boolean;
  hideTime?: boolean;
};

/**
 * 今天顶部的「进行中」卡片。desktop 为假时只有事项本身和收起、继续，
 * 不渲染关联、状态和未归入；row 与完成确认由页面提供，和其他列表共用。
 */
export function DailyOngoing({ desktop, items, parked, unassigned, links, busy, actions, row, confirmation }: {
  desktop: boolean; items: readonly DailyItem[]; parked: readonly DailyItem[];
  unassigned: Pick<DailyUnassignedPage, 'items' | 'targets'>; links: Readonly<Record<string, DailyWork[]>>;
  busy: boolean; actions: OngoingActions;
  row: (item: DailyItem, extra?: OngoingRowExtra) => ReactNode; confirmation: (item: DailyItem) => ReactNode;
}) {
  const [panel, setPanel] = useState<{ id: string; kind: 'park' | 'links' } | null>(null);
  const [showUnassigned, setShowUnassigned] = useState(false);
  const writable = useMobileWritable();
  const loose = desktop ? unassigned.items : [];
  if (!items.length && !parked.length && !loose.length) return null;

  const doing = desktop ? sortDoing(items, links) : items;
  const linksOf = (item: DailyItem) => desktop ? links[item.id] ?? [] : [];
  const hasNewResult = (item: DailyItem) => linksOf(item).some(work => work.newResult);
  const isOpen = (item: DailyItem, kind: 'park' | 'links') => panel?.id === item.id && panel.kind === kind;
  const toggle = (item: DailyItem, kind: 'park' | 'links') => setPanel(isOpen(item, kind) ? null : { id: item.id, kind });
  const list = (item: DailyItem) => isOpen(item, 'links') && linksOf(item).length > 0 &&
    <WorkList links={linksOf(item)} busy={busy} onOpen={actions.open} onUnlink={work => void actions.unlink(item, work)} />;

  const phases = new Map([...items.map(item => [item.id, '进行中'] as const), ...parked.map(item => [item.id, '稍后继续'] as const)]);
  const groups = ['进行中', '稍后继续', '待办']
    .map(name => [name, unassigned.targets.filter(target => (phases.get(target.id) ?? '待办') === name)] as const)
    .filter(([, targets]) => targets.length);

  function doingItem(item: DailyItem) {
    const own = linksOf(item);
    const { state, label, target } = summarizeWork(own);
    const only = own.length === 1 ? own[0] : null;
    return <div className="daily-ongoing-item" key={item.id}>
      <div className="daily-ongoing-head">
        {row(item, { onPark: () => toggle(item, 'park'), parkExpanded: isOpen(item, 'park'), hideTime: true })}
        {desktop && !own.length && <div className="daily-ongoing-state"><StateBadge state={state}>{label}</StateBadge></div>}
        {desktop && !!own.length && <Tooltip content={target ? openWorkLabel(target) : '展开查看每一项'}>
          <button type="button" className="daily-ongoing-state"
            onClick={() => target ? actions.open(target) : toggle(item, 'links')}>
            <StateBadge key={state} state={state}>{label}</StateBadge>
          </button>
        </Tooltip>}
        {own.length > 0 && <div className="daily-ongoing-line">
          {only ? <>
            <WorkRecap work={only} onOpen={actions.open} />
            <button type="button" className="daily-text-action daily-unlink" aria-label={`移出 ${only.title}`} disabled={busy}
              onClick={() => void actions.unlink(item, only)}>移出</button>
          </> : <button type="button" className="daily-text-action daily-links-toggle"
            aria-expanded={isOpen(item, 'links')} onClick={() => toggle(item, 'links')}>
            <span className="daily-recap">{workSummary(own)}</span><ChevronRight aria-hidden="true" />
          </button>}
        </div>}
      </div>
      {isOpen(item, 'park') && <ParkForm busy={busy} onCancel={() => setPanel(null)} onPark={reason => {
        void actions.park(item, reason).then(done => { if (done) setPanel(null); });
      }} />}
      {confirmation(item)}
      {list(item)}
    </div>;
  }

  function parkedItem(item: DailyItem) {
    const fresh = linksOf(item).filter(work => work.newResult);
    const reason = item.phase.state === 'parked' ? item.phase.reason : undefined;
    return <div className="daily-ongoing-item" key={item.id}>
      <div className="daily-ongoing-head">
        {row(item, { hideTime: true })}
        <div className="daily-ongoing-state">
          {fresh.length > 0 && <Tooltip content="查看新结果"><button type="button" className="daily-new-result" onClick={() => {
            const only = fresh.length === 1 ? fresh[0]! : null;
            if (only?.openable) actions.open(only);
            else toggle(item, 'links');
          }}><StateBadge state="wait">有新结果</StateBadge></button></Tooltip>}
          <button type="button" className="secondary-button compact" aria-label={`继续 ${item.title}`} disabled={busy || !writable}
            onClick={() => void actions.resume(item)}>继续</button>
        </div>
        {reason && <div className="daily-ongoing-line"><span className="daily-recap">在等：{reason}</span></div>}
      </div>
      {confirmation(item)}
      {list(item)}
    </div>;
  }

  return <section className="daily-section daily-ongoing" aria-label="进行中">
    <header>
      <h3 className="daily-group">进行中 <small>{doing.length}</small></h3>
      {loose.length > 0 && <button type="button" className="daily-text-action" aria-expanded={showUnassigned}
        onClick={() => setShowUnassigned(!showUnassigned)}>未归入 {loose.length}<ChevronRight aria-hidden="true" /></button>}
    </header>
    {showUnassigned && loose.length > 0 && <div className="daily-loose">
      <p>这些工作已经开始，但还没归到某件事</p>
      {loose.map(work => <UnassignedRow key={workId(work)} work={work} groups={groups} busy={busy} actions={actions} />)}
    </div>}
    {!doing.length && <p className="daily-ongoing-empty">还没有进行中的事。在会话里发出消息，或创建任务后，会显示在这里</p>}
    {doing.map(doingItem)}
    {parked.length > 0 && <details className="daily-parked">
      <summary>
        <Hourglass className="daily-parked-icon" aria-hidden="true" /><strong>稍后继续</strong><small>{parked.length}</small>
        {parked.some(hasNewResult) && <StateBadge state="wait">有新结果</StateBadge>}
        <ChevronRight className="daily-done-chevron" aria-hidden="true" />
      </summary>
      {parked.map(parkedItem)}
    </details>}
  </section>;
}
