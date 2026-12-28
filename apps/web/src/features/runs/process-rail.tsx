import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, CircleAlert, CircleStop, FileText, LoaderCircle, MessageSquare, Server, X } from 'lucide-react';
import { isActiveManagedProcess, ProcessPreviewSchema, ProcessLogSchema, ProcessStopReceiptSchema, ProcessSessionStopReceiptSchema, type ProcessPreview, type ProcessLog, type ProcessListItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { fetchJson } from '../../data/assistant-api.js';
import { Tooltip } from '../../components/tooltip.js';
import { TaskIconButton } from '../tasks/task-icon-button.js';
import { HostCapabilitiesPanel } from './host-capabilities.js';
import { useProcesses } from './runs-provider.js';
import { durationLabel } from './run-presentation.js';

const LABELS = { starting: '启动中', running: '运行中', stopping: '停止中', exited: '已退出', failed: '失败', recovery: '恢复核对' };
const PAGE_SIZE = 100;
interface StopConfirmation { processId: string; name: string; preview: ProcessPreview; commandId: string; error: string; sourceTitle?: string; scope?: 'session' }

/**
 * 进程停止流程：先读预览，需要确认时在行内确认；确认失败保留原命令身份重试，由服务端幂等核对。
 * 列表与详情共用同一份确认状态，切换侧栏视图不会丢失待核对的停止请求。
 */
export function useProcessStop(container: RefObject<HTMLElement | null>) {
  const { store } = useProcesses();
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<StopConfirmation | null>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const lock = useRef(false);

  function restoreFocus(processId: string) {
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected && !trigger.current.disabled) { trigger.current.focus({ preventScroll: true }); return; }
      const row = container.current?.querySelector<HTMLElement>(`[data-process-id="${CSS.escape(processId)}"]`);
      (row?.querySelector<HTMLButtonElement>('button') ?? container.current)?.focus({ preventScroll: true });
    });
  }
  function cancel() { if (!confirmation || lock.current) return; const id = confirmation.processId; setConfirmation(null); restoreFocus(id); }

  useEffect(() => {
    if (!confirmation) return;
    cancelButton.current?.focus({ preventScroll: true });
    // 捕获阶段拦截 Esc：先取消确认，不让侧栏把详情一起关掉。
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      cancel();
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [confirmation?.commandId, pending]);

  async function submit(input: StopConfirmation) {
    try {
      if (input.scope === 'session') {
        await fetchJson(`/api/processes/sessions/${input.preview.process.sessionId}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: input.commandId }) }, ProcessSessionStopReceiptSchema);
        return;
      }
      await fetchJson(`/api/processes/${input.processId}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: input.commandId, revision: input.preview.process.revision, taskRevision: input.preview.taskRevision, confirmed: true }) }, ProcessStopReceiptSchema);
    } finally { void store.refresh(); }
  }
  async function request(item: ProcessListItem, button: HTMLButtonElement) {
    if (lock.current) return;
    lock.current = true; trigger.current = button; setPending(item.processId); setFailure(''); setConfirmation(null);
    try {
      const preview = await fetchJson(`/api/processes/${item.processId}/stop-preview`, undefined, ProcessPreviewSchema);
      const input = { processId: item.processId, name: item.name, sourceTitle: item.taskTitle ?? '来源任务', preview, commandId: newCommandId(), error: '' };
      if (preview.needsConfirmation) setConfirmation(input);
      else { await submit(input); restoreFocus(item.processId); }
    } catch (error) { setFailure(error instanceof Error ? error.message : '停止结果尚未确认。'); }
    finally { lock.current = false; setPending(null); }
  }
  function requestSession(item: ProcessListItem, button: HTMLButtonElement) {
    if (lock.current) return;
    trigger.current = button; setFailure('');
    setConfirmation({ processId: item.processId, name: item.sessionTitle ?? '工作会话', commandId: newCommandId(), error: '', scope: 'session',
      preview: { process: item, taskRevision: null, needsConfirmation: true, impact: '这将结束该会话当前执行，并停止该会话全部托管进程。其他会话不受影响。' } });
  }
  async function confirm(input: StopConfirmation) {
    if (lock.current) return;
    lock.current = true; setPending(input.processId);
    try { await submit(input); setConfirmation(null); restoreFocus(input.processId); }
    catch (error) { setConfirmation(current => current?.commandId === input.commandId ? { ...current, error: error instanceof Error ? error.message : '停止结果尚未确认。' } : current); }
    finally { lock.current = false; setPending(null); }
  }
  return { failure, pending, confirmation, cancelButton, request, requestSession, confirm, cancel };
}
export type ProcessStopModel = ReturnType<typeof useProcessStop>;

function StopConfirm({ stop, input, detached }: { stop: ProcessStopModel; input: StopConfirmation; detached: boolean }) {
  return <div className="process-confirm" role="alert" aria-label={`停止「${input.name}」`} aria-busy={stop.pending === input.processId}>
    <CircleAlert aria-hidden="true" />
    <div className="process-confirm-copy"><p><strong>{detached ? `核对「${input.name}」的原停止请求。` : input.scope === 'session' ? `结束「${input.name}」的运行。` : `「${input.sourceTitle ?? '来源任务'}」仍在使用这个进程。`}</strong>{input.preview.impact}</p>{input.error && <p className="process-confirm-error" role="alert">{input.error}</p>}</div>
    <div className="run-row-actions">
      <button type="button" ref={stop.cancelButton} className="secondary-button compact" disabled={stop.pending !== null} onClick={stop.cancel}>取消</button>
      <button type="button" className="secondary-button compact danger" disabled={stop.pending !== null} onClick={() => void stop.confirm(input)}>{stop.pending === input.processId && <LoaderCircle className="spin" aria-hidden="true" />}{input.scope === 'session' ? '结束会话运行' : '仍然停止'}</button>
    </div>
  </div>;
}

function stoppable(item: ProcessListItem) { return !['exited', 'failed'].includes(item.state); }
function uptime(item: ProcessListItem, now: number) { return item.startedAt ? durationLabel((item.endedAt ? Date.parse(item.endedAt) : now) - Date.parse(item.startedAt)) : '尚未启动'; }

/** 来源：任务可打开任务详情，工作会话可进入会话；来源已失效时如实说明。 */
function ProcessSource({ item, onOpenTask, onOpenSession }: { item: ProcessListItem; onOpenTask: (id: string, trigger: HTMLElement) => void; onOpenSession: (id: string) => void }) {
  if (item.taskAvailable && item.taskId) return <Tooltip content={item.taskTitle ?? undefined}><button type="button" className="inline-link" aria-label={`来源任务：${item.taskTitle ?? item.taskId}`} onClick={(event) => onOpenTask(item.taskId!, event.currentTarget)}>{item.taskTitle}</button></Tooltip>;
  if (item.taskId) return <span>来源任务已不可用</span>;
  if (item.sessionAvailable) return <button type="button" className="inline-link" aria-label={`来源会话：${item.sessionTitle ?? '工作会话'}`} onClick={() => onOpenSession(item.sessionId)}>{item.sessionTitle ?? '工作会话'}</button>;
  return <span>来源会话已不可用</span>;
}

/**
 * 任务页侧栏上半部分：运行中的托管进程。没有进程时只保留一行“暂无”，把空间让给定时安排。
 */
export function ProcessRailList({ stop, onOpen, onOpenTask, onOpenSession }: {
  stop: ProcessStopModel;
  onOpen: (id: string, trigger: HTMLElement) => void; onOpenTask: (id: string, trigger: HTMLElement) => void; onOpenSession: (id: string) => void;
}) {
  const { store, data, error, loading, offset } = useProcesses();
  const items = data?.processes.filter(isActiveManagedProcess) ?? [];
  const confirmation = stop.confirmation;
  const detached = !!confirmation && !items.some(item => item.processId === confirmation.processId);

  return <section className="task-rail-section process-rail" aria-labelledby="task-rail-processes" aria-busy={loading} data-rail-section="processes" tabIndex={-1}>
    <header className="task-rail-heading">
      <h2 id="task-rail-processes"><Server aria-hidden="true" />运行中进程{data && <span className="task-rail-count">{data.total || '暂无'}</span>}</h2>
      <HostCapabilitiesPanel />
    </header>
    {!data && !error && <p className="task-rail-muted loading-reveal" role="status">正在读取进程…</p>}
    {error && <p className="task-rail-alert" role="alert">{error}<button type="button" className="inline-link" onClick={() => void store.refresh()}>重试读取进程</button></p>}
    {stop.failure && <p className="task-rail-alert" role="alert">{stop.failure}</p>}
    {items.length > 0 && <div className="process-rail-list" role="region" aria-label="运行中进程">
      {items.map((item) => {
        const confirming = confirmation?.processId === item.processId ? confirmation : null;
        return <article key={item.processId} className="process-rail-row" data-process-id={item.processId}>
          <button type="button" className="process-rail-open" aria-label={`查看进程：${item.name}`} onClick={(event) => onOpen(item.processId, event.currentTarget)}>
            <span className={`process-dot ${item.state}`} aria-hidden="true" />
            <strong title={item.name}>{item.name}</strong>
            <span className="process-rail-port">{item.port ? `:${item.port}` : <span title="尚无已核对的监听端口">无端口</span>}</span>
          </button>
          <div className="process-rail-meta">
            <ProcessSource item={item} onOpenTask={onOpenTask} onOpenSession={onOpenSession} />
            {item.state !== 'running' && <small title={item.reason}>{LABELS[item.state]}</small>}
          </div>
          <div className="process-rail-actions">
            <button type="button" className="secondary-button compact" aria-label={`查看「${item.name}」日志`} onClick={(event) => onOpen(item.processId, event.currentTarget)}><FileText aria-hidden="true" />日志</button>
            {stoppable(item) && <button type="button" className="secondary-button compact danger" aria-label={`停止「${item.name}」`} disabled={stop.pending !== null || !!confirming || item.state === 'stopping'} onClick={(event) => void stop.request(item, event.currentTarget)}>
              <CircleStop aria-hidden="true" />{stop.pending === item.processId ? '处理中…' : item.state === 'stopping' ? '停止中' : '停止'}
            </button>}
          </div>
          {confirming && <StopConfirm stop={stop} input={confirming} detached={false} />}
        </article>;
      })}
    </div>}
    {confirmation && detached && <aside data-process-id={confirmation.processId} aria-label="停止结果核对"><StopConfirm stop={stop} input={confirmation} detached /></aside>}
    {data && (offset > 0 || data.nextOffset !== null) && <div className="process-rail-pages">
      <TaskIconButton label="上一页进程" disabled={loading || !offset} onClick={() => void store.refresh(Math.max(0, offset - PAGE_SIZE))}><ChevronLeft /></TaskIconButton>
      <TaskIconButton label="下一页进程" disabled={loading || data.nextOffset === null} onClick={() => void store.refresh(data.nextOffset!)}><ChevronRight /></TaskIconButton>
    </div>}
  </section>;
}

/**
 * 侧栏原位展示的进程详情：名称与端口、来源、PID 与已运行时长、日志尾部和停止。
 * 进程结束后移出活跃列表，详情保留最后的信息和日志，直到用户关闭。
 */
export function ProcessRailDetail({ processId, stop, onClose, onOpenTask, onOpenSession }: {
  processId: string; stop: ProcessStopModel; onClose: () => void;
  onOpenTask: (id: string, trigger: HTMLElement) => void; onOpenSession: (id: string) => void;
}) {
  const { data } = useProcesses();
  const [now, setNow] = useState(Date.now);
  const [ended, setEnded] = useState<ProcessListItem | null>(null);
  const last = useRef<ProcessListItem | null>(null);
  const [log, setLog] = useState<ProcessLog | null>(null), [logError, setLogError] = useState('');
  const known = data?.processes.find(item => item.processId === processId);
  const live = known && isActiveManagedProcess(known) ? known : null;
  if (live) last.current = live;
  const item = live ?? ended ?? last.current;

  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    if (!data || live) { setEnded(null); return; }
    // 已结束的进程不再出现在列表里，“已运行”时长固定在发现它结束的时刻。
    const base = known ?? last.current;
    if (base) setEnded(current => current?.processId === processId ? current : { ...base, endedAt: base.endedAt ?? new Date().toISOString() });
  }, [data, live, processId]);
  useEffect(() => {
    let cancelled = false, cursor = 0, timer: ReturnType<typeof setTimeout>;
    setLog(null); setLogError('');
    async function read() {
      try {
        const result = await fetchJson(`/api/processes/${processId}/logs?after=${cursor}`, undefined, ProcessLogSchema);
        if (cancelled) return;
        if (!result.available) setLogError('日志暂不可用，正在重试。');
        else { setLogError(''); cursor = result.cursor; setLog((previous) => result.unchanged && previous ? previous : result); }
      } catch (error) { if (!cancelled) setLogError(error instanceof Error ? error.message : '日志读取失败。'); }
      finally { if (!cancelled) timer = setTimeout(() => void read(), 2000); }
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [processId]);

  const closeOnEscape = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); }
  };
  if (!item) return <section className="process-detail" aria-label="进程详情" onKeyDown={closeOnEscape}>
    <header className="process-detail-header"><div><h2>进程详情</h2></div><TaskIconButton label="关闭进程详情" onClick={onClose}><X /></TaskIconButton></header>
    <p className="task-rail-muted loading-reveal" role="status">{data ? '这个进程已不在运行列表中。' : '正在读取进程…'}</p>
  </section>;

  const isEnded = !live;
  const confirming = stop.confirmation?.processId === item.processId ? stop.confirmation : null;
  return <section className="process-detail" aria-label="进程详情" data-process-id={item.processId} onKeyDown={closeOnEscape}>
    <header className="process-detail-header">
      <span className={`process-dot ${isEnded ? 'exited' : item.state}`} aria-hidden="true" />
      <div>
        <h2 title={item.name}>{item.name}{item.port && <span className="process-rail-port">:{item.port}</span>}</h2>
        <p>{isEnded ? '已结束 · 日志保留到关闭' : `${LABELS[item.state]}${item.mode === 'foreground' ? ' · 前台执行' : ''}`}</p>
      </div>
      <TaskIconButton label="关闭进程详情" onClick={onClose}><X /></TaskIconButton>
    </header>
    {!isEnded && <div className="process-detail-actions">
      {item.sessionAvailable && <button type="button" className="secondary-button compact" onClick={() => onOpenSession(item.sessionId)}><MessageSquare aria-hidden="true" />打开来源会话</button>}
      {stoppable(item) && <button type="button" className="secondary-button compact danger" disabled={stop.pending !== null || !!confirming || item.state === 'stopping'} onClick={(event) => void stop.request(item, event.currentTarget)}>
        <CircleStop aria-hidden="true" />{stop.pending === item.processId ? '处理中…' : item.state === 'stopping' ? '停止中' : '停止进程'}
      </button>}
      {!item.taskId && stoppable(item) && <button type="button" className="secondary-button compact" disabled={stop.pending !== null || !!stop.confirmation} onClick={(event) => stop.requestSession(item, event.currentTarget)}>结束会话运行</button>}
    </div>}
    {confirming && <StopConfirm stop={stop} input={confirming} detached={isEnded} />}
    {stop.failure && <p className="task-rail-alert" role="alert">{stop.failure}</p>}
    <dl className="process-detail-facts">
      <div><dt>来源</dt><dd><ProcessSource item={item} onOpenTask={onOpenTask} onOpenSession={onOpenSession} />{item.taskId && !item.taskRunning && !isEnded && stoppable(item) && <small>任务不在执行</small>}</dd></div>
      <div><dt>PID</dt><dd>{item.pid ?? '—'}</dd></div>
      <div><dt>已运行</dt><dd>{uptime(item, now)}</dd></div>
      <div><dt>命令</dt><dd><code title={item.command}>{item.command}</code></dd></div>
      {item.state !== 'running' && item.reason && <div><dt>状态说明</dt><dd>{item.reason}</dd></div>}
    </dl>
    <div className="process-log-box">
      {logError && <p className="process-log-notice" role="alert">{logError}</p>}
      {log?.truncated && <p className="process-log-notice">较早日志已截断，仅显示最近的完整行。</p>}
      <pre className="process-log" aria-label={`${item.name} 日志尾部`}>{log?.text || (log ? '尚无完整日志行。' : <span className="loading-reveal">正在读取日志…</span>)}</pre>
    </div>
  </section>;
}
