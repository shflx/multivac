import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronRight, CircleAlert, CircleCheck, LoaderCircle, X } from 'lucide-react';
import { type SubagentListItem } from '@multivac/contracts';
import { batches, modes, partition, phase, sections, statusLabel } from './collaboration.js';
import './collaboration.css';

type Props = { items: readonly SubagentListItem[]; open: (id: string) => void };
type BarProps = Props & {
  commandId: string;
  root: RefObject<HTMLElement | null>;
  onExpandSession?: (() => void) | undefined;
  mainStatus: string;
  startedAt: string | null | undefined;
};

/** 跨工作区并排/聚焦切换重挂保留本轮协作现场的展开意图。 */
const expandedCommands = new Set<string>();

function duration(ms: number, long = false) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return long ? `${minutes} 分 ${rest} 秒` : `${minutes}:${rest}`;
}

function useClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function MainDuration({ startedAt }: Pick<BarProps, 'startedAt'>) {
  const now = useClock(!!startedAt);
  const elapsed = startedAt ? now - Date.parse(startedAt) : NaN;
  return elapsed >= 0 ? <span>{duration(elapsed, true)}</span> : null;
}

/** 卡片默认保持两行；仅失败或异常态补充简短原因，详细过程点开只读会话查看。 */
function failureDetail(item: SubagentListItem) {
  if (phase(item) !== 'failed') return '';
  return `${statusLabel(item)}：${item.summary.trim() || '未记录具体原因'}`;
}

function Delegations({ items, open }: Props) {
  const now = useClock(items.some(item => item.status === 'running' && !item.stopConfirmed));
  return items.map(item => {
    const state = phase(item);
    const Icon = state === 'running' ? LoaderCircle : state === 'completed' ? CircleCheck : CircleAlert;
    const heading = item.title?.trim() || item.goal;
    const failure = failureDetail(item);
    // 服务端按 createdAt 计时，只在事件时更新 elapsedMs；停止待核对时不能推算仍在执行。
    const live = item.status === 'running' && !item.stopConfirmed ? now - Date.parse(item.createdAt) : 0;
    const time = duration(live > item.elapsedMs ? live : item.elapsedMs);
    return <button type="button" className={`delegation ${state}`} key={item.id}
      aria-label={`查看子智能体过程：${heading}，${item.agent.name}，${statusLabel(item)}`} aria-haspopup="dialog" onClick={() => open(item.id)}>
      <Icon className={`st${state === 'running' ? ' spin' : ''}`} aria-hidden="true" />
      <span className="delegation-body">
        <span className="goal" title={item.goal}>{heading}</span>
        {failure && <span className="delegation-detail" title={failure}>{failure}</span>}
      </span>
      <span className="delegation-meta">
        <span className="agent" title={item.agent.name}>{item.agent.name}</span>
        {item.mode !== 'read' && <><span className="sep" aria-hidden="true">·</span><span className={`mode ${item.mode}`}>{modes[item.mode]}</span></>}
        <span className="sep" aria-hidden="true">·</span>
        <span className="time">{time}</span>
      </span>
      <ChevronRight className="chev" aria-hidden="true" />
    </button>;
  });
}

function Failures({ count }: { count: number }) {
  return count > 0 ? <span> · <span className="fail">{count} 项失败</span></span> : null;
}

export function DelegationCards({ items, open }: Props) {
  return batches(items).map(group => {
    const { running, completed, failed } = partition(group);
    return <section key={group[0]!.id} className="delegation-batch" aria-label="子智能体委派">
      {group.length > 1 && <header><Bot aria-hidden="true" /><span>{group.length} 项委派
        {running.length > 0 && ` · ${running.length} 项执行中`}
        {completed.length > 0 && ` · ${completed.length} 项完成`}
        <Failures count={failed.length} /></span></header>}
      <Delegations items={group} open={open} />
    </section>;
  });
}

export function CollaborationBar({ commandId, items, open, mainStatus, startedAt, root, onExpandSession }: BarProps) {
  const [expanded, setExpanded] = useState(() => Boolean(commandId && expandedCommands.has(commandId)));
  const [, setPortalReady] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => { if (expanded && root.current) setPortalReady(true); }, [expanded, root]);
  const groups = partition(items);
  const { running, failed } = groups;
  const ended = items.length - running.length;
  function toggle() {
    if (expanded) {
      if (commandId) expandedCommands.delete(commandId);
      setExpanded(false);
      return;
    }
    if (commandId) expandedCommands.add(commandId);
    // 并排窄栏下点查看先自动放大会话，重挂后依据 expandedCommands 直接展示协作现场。
    if (onExpandSession && root.current && root.current.clientWidth <= 680) onExpandSession();
    setExpanded(true);
  }
  function close() {
    if (commandId) expandedCommands.delete(commandId);
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <button type="button" ref={trigger} className="collaboration-bar" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
      onClick={toggle}>
      <span className="main-state"><LoaderCircle className="spin" aria-hidden="true" />主智能体{mainStatus}</span>
      <span className="sep" />
      <span className="text">
        {running.length ? <>
          <span><b>{running.length}</b> 个智能体工作中</span>
          <span className="wide">：{running.map(item => item.agent.name).join('、')}
            {ended > 0 && ` · 已结束 ${ended} 项`}</span>
        </> : <span>{ended} 项委派已<span className="wide">全部</span>结束</span>}
        <Failures count={failed.length} />
      </span>
      <span className="open">{expanded ? '收起' : '查看'}</span>
    </button>
    {expanded && root.current && createPortal(
      <aside id={id} className="collaboration-panel" aria-label="协作现场"
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
        <header><b>协作现场</b><small>当前请求</small>
          <button type="button" className="icon-btn" aria-label="关闭协作现场" autoFocus onClick={close}><X /></button>
        </header>
        <div className="panel-body">
          <h4>主智能体</h4>
          <div className="main-row"><LoaderCircle className="spin" aria-hidden="true" /><b>{mainStatus}</b><MainDuration startedAt={startedAt} /></div>
          {sections.map(([key, title]) => {
            const group = groups[key];
            return group.length > 0 && <section key={key}>
              <h4>{title} · {group.length}</h4>
              <Delegations items={group} open={open} />
            </section>;
          })}
        </div>
      </aside>,
      root.current,
    )}
  </>;
}
