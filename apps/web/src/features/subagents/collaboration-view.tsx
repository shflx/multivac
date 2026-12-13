import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronRight, CircleAlert, CircleCheck, LoaderCircle, X } from 'lucide-react';
import { type SubagentListItem } from '@multivac/contracts';
import { batches, clock, lowBudget, modes, partition, phase, roundKey, statusLabel, summarizeRound, type Round } from './collaboration.js';
import { RoundOverview, RoundTimeline, Slots } from './collaboration-timeline.js';
import './collaboration.css';

type Props = { items: readonly SubagentListItem[]; open: (id: string) => void };
type BarProps = {
  sessionId: string;
  round: Round;
  open: (id: string) => void;
  root: RefObject<HTMLElement | null>;
  onExpandSession?: (() => void) | undefined;
  /** 仅描述当前活动命令的主智能体状态，不用于旧轮。 */
  mainStatus: string;
};

/** 跨会话切换、工作区并排/聚焦切换重挂保留每轮协作现场的展开与关闭意图；按会话和命令或任务运行隔离。 */
const expandedCommands = new Set<string>();
const dismissedCommands = new Set<string>();

function useClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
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
    const time = clock(Math.max(live, item.elapsedMs));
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

export function CollaborationBar({ sessionId, round, open, mainStatus, root, onExpandSession }: BarProps) {
  const task = round.main.kind === 'task' ? round.main : null;
  const key = roundKey(sessionId, round);
  // 返回并排分屏（存在 onExpandSession）时不自动恢复展开态，避免协作面板覆盖分栏会话。
  const [expanded, setExpanded] = useState(() => !onExpandSession && expandedCommands.has(key));
  const [dismissed, setDismissed] = useState(() => dismissedCommands.has(key));
  const [, setPortalReady] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => { if (expanded && root.current) setPortalReady(true); }, [expanded, root]);
  useEffect(() => {
    if (!onExpandSession) return;
    expandedCommands.delete(key);
    const host = root.current;
    if (!expanded || !host) return;
    const collapseIfNarrow = () => { if (host.clientWidth <= 680) setExpanded(false); };
    collapseIfNarrow();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(collapseIfNarrow);
    observer.observe(host);
    return () => observer.disconnect();
  }, [onExpandSession, key, expanded, root]);
  const summary = useMemo(() => summarizeRound(round.items), [round.items]);
  const busy = summary.running.length;
  // 面板与协作条共用这一个时钟；没有运行中的委派时停止计时。
  const nowMs = useClock(busy > 0);
  if (dismissed) return null;
  const mainLabel = task?.label ?? (round.main.kind === 'active' ? mainStatus : round.main.kind === 'ended' ? '已结束' : '待核对');
  // 只有主轮确认结束且委派全部结束，才宣告本轮结束并允许关闭协作条。
  const done = busy === 0 && round.main.kind === 'ended';
  const budgets = summary.running.flatMap(item => lowBudget(item, nowMs)?.leftMs ?? []);
  const shortest = budgets.length ? Math.min(...budgets) : null;
  function toggle() {
    if (expanded) {
      expandedCommands.delete(key);
      setExpanded(false);
      return;
    }
    expandedCommands.add(key);
    // 并排窄栏下不原地展开面板，直接放大会话，重挂进入聚焦模式后再展开。
    if (onExpandSession && root.current && root.current.clientWidth <= 680) {
      onExpandSession();
      return;
    }
    setExpanded(true);
  }
  function close() {
    expandedCommands.delete(key);
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function dismiss() {
    expandedCommands.delete(key);
    dismissedCommands.add(key);
    setDismissed(true);
    // 协作条移除后把焦点交给输入区，避免焦点落回页面顶部。
    root.current?.querySelector<HTMLElement>('.assistant-composer-dock textarea, .composer-collapsed-trigger')?.focus({ preventScroll: true });
  }
  return <>
    <div className={`collaboration-bar${expanded ? ' expanded' : ''}`}>
      <button type="button" ref={trigger} className="collaboration-toggle" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        onClick={toggle}>
        {done
          ? <span className="main-state done"><CircleCheck aria-hidden="true" />本轮已结束</span>
          : <span className="main-state"><LoaderCircle className="spin" aria-hidden="true" />主智能体{mainLabel}</span>}
        <span className="sep" />
        {busy > 0 && <Slots busy={busy} />}
        <span className="text">
          {busy > 0 ? <>
            <b>{busy}</b> 个智能体工作中
            {shortest !== null && <> · 剩余时限最短 <b className="warn">{clock(shortest)}</b></>}
          </> : done ? <>
            {summary.total} 项委派 · {summary.completed.length} 项完成
            {summary.failed.length > 0 && <> · <span className="fail">{summary.failed.length} 项失败</span></>}
            {summary.changedFiles > 0 && ` · 改动 ${summary.changedFiles} 个文件`}
          </> : `${summary.total} 项委派已全部结束`}
        </span>
        <span className="open">{expanded ? '收起' : '查看'}</span>
      </button>
      {done && <button type="button" className="collaboration-dismiss" aria-label="关闭协作条" title="关闭协作条" onClick={dismiss}><X aria-hidden="true" /></button>}
    </div>
    {expanded && root.current && createPortal(
      <aside id={id} className="collaboration-panel" aria-label="协作现场"
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
        <header><b>协作现场</b><small>{task ? '当前运行' : round.runId ? '本轮运行' : '当前请求'}</small>
          <button type="button" className="icon-btn" aria-label="关闭协作现场" autoFocus onClick={close}><X /></button>
        </header>
        <div className="panel-body">
          <RoundOverview round={round} summary={summary} mainLabel={mainLabel} nowMs={nowMs} />
          <RoundTimeline round={round} nowMs={nowMs} open={open} />
        </div>
      </aside>,
      root.current,
    )}
  </>;
}
