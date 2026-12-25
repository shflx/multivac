import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, CircleAlert, LoaderCircle } from 'lucide-react';
import { useFocusQuiet } from '../tasks/task-requests-provider.js';
import { useProcesses, useRuns } from './runs-provider.js';
import { activeRunStates, runStateLabel, runSummary } from './run-presentation.js';
import { runIndicatorView } from './run-indicator-state.js';

type Navigation = {
  onViewRuns?: (() => void) | undefined; onOpenSession: (id: string) => void; onOpenTask: (id: string) => void;
};

export function RunIndicator({ onViewRuns, onOpenSession, onOpenTask }: Navigation) {
  const runs = useRuns();
  const processes = useProcesses();
  const { state, label, summary, error, checking } = runIndicatorView(runs, processes);
  const idleStatic = state === 'idle' && !error && !checking;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), popover = useRef<HTMLDivElement>(null);
  const id = useId();
  const quiet = useFocusQuiet();
  // 静默时只隐藏入口并保持原宽度（含小数，取整会让相邻按钮移位）；已打开的弹层不受影响。
  useLayoutEffect(() => {
    const element = root.current;
    if (!quiet || !element) return;
    element.style.width = `${element.getBoundingClientRect().width}px`;
    return () => { element.style.width = ''; };
  }, [quiet]);
  function close(restore = true) { setOpen(false); if (restore) root.current?.querySelector<HTMLButtonElement>('.run-indicator')?.focus(); }
  useEffect(() => {
    if (idleStatic) setOpen(false);
  }, [idleStatic]);
  useEffect(() => {
    if (!open) return;
    popover.current?.querySelector<HTMLButtonElement>('button')?.focus();
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) close(!(event.target instanceof Element && event.target.closest('button,a,input,textarea,select,[tabindex]')));
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    }
    document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true); };
  }, [open]);
  return <div className={`run-indicator-root${quiet ? ' quiet' : ''}`} ref={root} onBlur={(event) => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    {idleStatic ? (
      <span className="run-indicator idle" role="status" aria-label={`${label}：${summary}`}>
        <span className="run-indicator-dot" aria-hidden="true" /><span>{label}</span>
      </span>
    ) : (
      <button type="button" className={`icon-button run-indicator ${error || checking ? 'unknown' : state}`} aria-label={`${label}：${summary}`} aria-haspopup="dialog" aria-expanded={open} aria-controls={id} onClick={() => { if (open) close(); else { setOpen(true); void runs.store.refresh(); void processes.store.refresh(); } }}>
        <span className="run-indicator-dot" aria-hidden="true" /><span>{label}</span>
      </button>
    )}
    {open && !idleStatic && <div id={id} ref={popover} className={`run-popover${runIndicatorView(runs, processes).empty ? ' empty' : ''}`} role="dialog" aria-label="运行状态" aria-busy={runs.loading || processes.loading} onKeyDown={(event) => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }}>
      <RunIndicatorContent runs={runs} processes={processes} onClose={() => close(false)} onViewRuns={onViewRuns} onOpenSession={onOpenSession} onOpenTask={onOpenTask} />
    </div>}
  </div>;
}

function trimRetryHint(message: string): string {
  return message.replace(/[，,]?\s*请重试[。.]?$/u, '').replace(/[。.]$/u, '');
}

/** 合并两路报错为单条紧凑文案，避免两路同时超时把弹层挤满。 */
function combinedErrorText(runsError: string, processesError: string): string {
  if (runsError && processesError) {
    if (runsError.includes('超时') && processesError.includes('超时')) return '任务与进程状态读取超时';
    return `${trimRetryHint(runsError)}；${trimRetryHint(processesError)}`;
  }
  return trimRetryHint(runsError || processesError);
}

/** 弹层独立呈现两路读取状态，任一路失败时仍保留已确认的明细。 */
export function RunIndicatorContent({ runs, processes, onClose, onViewRuns, onOpenSession, onOpenTask }: Navigation & {
  runs: ReturnType<typeof useRuns>; processes: ReturnType<typeof useProcesses>; onClose: () => void;
}) {
  const { data, error, store } = runs;
  const { state, label, counts, activeProcesses, empty, checking, confirmed, error: statusError } = runIndicatorView(runs, processes);
  const runsInitial = !data && !error;
  const processesInitial = !processes.overview && !processes.error;
  const runsRetrying = runs.loading && !!error;
  const processesRetrying = processes.loading && !!processes.error;
  const retrying = runsRetrying || processesRetrying;
  const hasSnapshot = !!data || !!processes.overview;
  const headerSummary = confirmed ? runSummary(counts) : statusError ? '暂时无法核对最新运行状态' : '正在读取运行事实';
  const normalRunningCount = Math.max(0, counts.running - counts.anomalies);
  const groups = [
    { title: '异常', attention: true, count: counts.anomalies || 0, items: data?.highlights.filter((item) => item.anomaly && activeRunStates.has(item.state)) ?? [] },
    { title: '任务', attention: false, count: normalRunningCount, items: data?.highlights.filter((item) => !item.anomaly && activeRunStates.has(item.state)) ?? [] },
  ].filter((group) => group.items.length > 0);
  const hasBody = groups.length > 0 || activeProcesses.length > 0 || !!counts.processesRecovery || empty || (!!data && data.total > data.highlights.length);
  const retryFailed = () => {
    if (error) void store.refresh();
    if (processes.error) void processes.store.refresh();
  };
  return <>
    <header>
      <div className="run-popover-title">
        <strong>{label}</strong>
        {(checking || statusError) && <span>{headerSummary}</span>}
      </div>
      {onViewRuns && <button type="button" className="run-popover-all" onClick={() => { onClose(); onViewRuns(); }}>查看全部<ArrowRight aria-hidden="true" /></button>}
    </header>
    {!error && !processes.error && (runsInitial || processesInitial) && (
      <div className="run-popover-notice checking" role="status">
        <LoaderCircle className="spin" aria-hidden="true" />
        <span className="run-popover-notice-text loading-reveal">
          {runsInitial && processesInitial ? '正在读取运行状态…' : runsInitial ? '正在读取任务运行状态…' : '正在读取进程明细…'}
        </span>
      </div>
    )}
    {(error || processes.error) && (
      <div className="run-popover-notice error" role="alert">
        {retrying ? <LoaderCircle className="spin" aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
        <span className="run-popover-notice-text">
          {combinedErrorText(error, processes.error)}
          {retrying ? (
            <small role="status">正在核对{runsRetrying && processesRetrying ? '任务与进程' : runsRetrying ? '任务运行' : '进程'}状态，暂保留上次确认结果…</small>
          ) : hasSnapshot ? (
            <small>当前展示为上次确认结果</small>
          ) : null}
        </span>
        <button type="button" className="run-popover-retry" onClick={retryFailed}>重试</button>
      </div>
    )}
    {hasBody && <div className="run-popover-body">
      {groups.map((group) => <section key={group.title} aria-label={group.title}>
        <h3><span>{group.title}</span><span className={`run-popover-count${group.attention ? ' attention' : ''}`}>{group.count || group.items.length}</span></h3>
        {group.items.slice(0, 5).map((item) => {
          const badge = item.anomaly || item.state !== 'running' ? runStateLabel(item) : '';
          const detail = [badge, item.reason].filter(Boolean).join(' · ');
          return <button type="button" className="run-popover-row" key={item.taskId} onClick={() => {
            onClose(); if (item.sessionAvailable && item.sessionId) onOpenSession(item.sessionId); else onOpenTask(item.taskId);
          }}>
            <span className={`run-popover-icon ${item.anomaly ? 'attention' : 'running'}`} aria-hidden="true">
              {item.anomaly ? <CircleAlert /> : <LoaderCircle className="spin" />}
            </span>
            <span className="run-popover-text">
              <strong title={item.title}>{item.title}</strong>
              {detail && <small title={detail}>{detail}</small>}
            </span>
            <ArrowRight aria-hidden="true" />
          </button>;
        })}
      </section>)}
      {activeProcesses.length > 0 && <section aria-label="进程">
        <h3><span>进程</span><span className="run-popover-count">{counts.processesRunning}</span></h3>
        {activeProcesses.slice(0, 5).map((item) => {
          const stateText = item.state === 'starting' ? '启动中' : item.state === 'stopping' ? '停止中' : '';
          const detail = [stateText, item.mode === 'foreground' ? '前台执行' : '', item.taskTitle ?? item.sessionTitle ?? '工作会话', item.port ? `端口 ${item.port}` : ''].filter(Boolean).join(' · ');
          return <button type="button" className="run-popover-row" key={item.processId} onClick={() => {
            onClose();
            if (item.taskAvailable && item.taskId) onOpenTask(item.taskId);
            else if (item.sessionAvailable) onOpenSession(item.sessionId);
            else onViewRuns?.();
          }} disabled={!item.taskAvailable && !item.sessionAvailable && !onViewRuns}>
            <span className="run-popover-icon running" aria-hidden="true"><LoaderCircle className="spin" /></span>
            <span className="run-popover-text">
              <strong title={item.name}>{item.name}</strong>
              {detail && <small title={detail}>{detail}</small>}
            </span>
            <ArrowRight aria-hidden="true" />
          </button>;
        })}
        {counts.processesRunning > 5 && <p className="run-popover-empty">显示前 5 个活跃进程，共 {counts.processesRunning} 个；完整列表可在任务页查看。</p>}
      </section>}
      {!!counts.processesRecovery && <p className="run-popover-empty" role="status">{counts.processesRecovery} 个进程正在恢复核对，停止状态尚未确认。</p>}
      {empty && <p className="run-popover-empty">没有运行中的任务会话或进程。</p>}
      {data && data.total > data.highlights.length && <p className="run-popover-empty">更多运行项可在任务页查看。</p>}
    </div>}
  </>;
}
