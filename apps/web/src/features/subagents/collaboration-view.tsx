import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CircleCheck, LoaderCircle, X } from 'lucide-react';
import { Tooltip } from '../../components/tooltip.js';
import { clock, lowBudget, roundKey, summarizeRound, type Round } from './collaboration.js';
import { RoundOverview, RoundTimeline, Slots } from './collaboration-timeline.js';
import './collaboration.css';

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

function Failures({ count }: { count: number }) {
  return count > 0 ? <span> · <span className="fail">{count} 项失败</span></span> : null;
}

export function CollaborationBar({ sessionId, round, open, mainStatus, root, onExpandSession }: BarProps) {
  const task = round.main.kind === 'task' ? round.main : null;
  const key = roundKey(sessionId, round);
  // 返回并排分屏（存在 onExpandSession）时不自动恢复展开态，避免协作面板覆盖分栏会话。
  const [expanded, setExpanded] = useState(() => !onExpandSession && expandedCommands.has(key));
  const [dismissed, setDismissed] = useState(() => dismissedCommands.has(key));
  // 宿主在首次提交后才取用：恢复展开时若与会话正文同一次提交，面板会先于正文插入宿主而占到左列。
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => { setPortalHost(root.current); }, [root]);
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
      {done && <Tooltip content="关闭协作条"><button type="button" className="collaboration-dismiss" aria-label="关闭协作条" onClick={dismiss}><X aria-hidden="true" /></button></Tooltip>}
    </div>
    {expanded && portalHost && createPortal(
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
      portalHost,
    )}
  </>;
}
