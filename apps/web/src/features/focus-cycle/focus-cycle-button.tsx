import { Fragment, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { FocusCycle } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
import { useTaskRequests, type TaskRequestsStore } from '../tasks/task-requests-provider.js';
import { FOCUS_PHASES, focusView, formatCountdown, formatMinutes, NEXT_PHASE, parseMinutes, PHASE_LABELS, type ClockSample, type FocusPhase, type FocusView } from './focus-clock.js';
import { dayMinutes } from './focus-time-store.js';
import { useFocusTime } from './use-focus-time.js';
import './focus-cycle.css';

const CLOCK_DRIFT_MS = 2_000;
const RING_RADIUS = 12;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

const GLYPHS: Record<FocusCycle['phase'], ReactNode> = {
  off: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" /></>,
  harvest: <><circle cx="12" cy="12" r="3" fill="currentColor" /><path d="M3.5 3.5 7 7M20.5 3.5 17 7M3.5 20.5 7 17M20.5 20.5 17 17" /></>,
  focus: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="2.5" fill="currentColor" /></>,
  rest: <path d="M4 9h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 10h1.5a2.5 2.5 0 0 1 0 5H17M8 3v2m5-2v2" />,
};

function Glyph({ className, children }: { className?: string; children: ReactNode }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

/** 按采样推算的当前显示，对齐到秒刷新。 */
function useFocusView(clock: ClockSample | null, store: TaskRequestsStore): FocusView | null {
  const [, redraw] = useState(0);

  useEffect(() => {
    if (!clock || clock.cycle.phase === 'off') return;
    // 单调时钟可能在电脑睡眠时停走；与墙钟明显错位时重新采样。
    const wallOffset = () => Date.now() - performance.now();
    let offset = wallOffset();
    const tick = () => {
      if (Math.abs(wallOffset() - offset) > CLOCK_DRIFT_MS) { offset = wallOffset(); void store.refreshCycle(); }
      redraw((value) => value + 1);
    };

    const remaining = clock.cycle.endsAt - clock.serverNow - (performance.now() - clock.sampledAt);
    let interval: ReturnType<typeof setInterval> | undefined;
    const aligned = setTimeout(() => { tick(); interval = setInterval(tick, 1000); }, Math.max(0, remaining % 1000) + 5);
    return () => { clearTimeout(aligned); clearInterval(interval); };
  }, [clock, store]);

  return clock && focusView(clock, performance.now());
}

/** 顶栏专注循环：图标颜色表示阶段、外圈表示进度，点击展开面板切换阶段或调整时长。
 * 到点后停在当前阶段，图标持续荡开波纹直到用户点开，由用户决定何时进入下一阶段。
 * 只在读取循环时钟的本机桌面显示。 */
export function FocusCycleButton({ onOpenTime }: { onOpenTime: () => void }) {
  const { clock, cycleError, store } = useTaskRequests();
  return store?.readsClock ? <CycleControl clock={clock} cycleError={cycleError} store={store} onOpenTime={onOpenTime} /> : null;
}

function CycleControl({ clock, cycleError, store, onOpenTime }: { clock: ClockSample | null; cycleError: string; store: TaskRequestsStore; onOpenTime: () => void }) {
  const view = useFocusView(clock, store);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLElement>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const discard = useRef(false);
  /** 用户已看到的那次到点，以结束时间区分；延长后再次到点会重新提醒。 */
  const [seenDue, setSeenDue] = useState<number | null>(null);
  const id = useId();
  const phase = view?.phase ?? 'off';
  const counting = view && view.phase !== 'off' && !view.due ? view : null;
  const due = view && view.phase !== 'off' && view.due ? view : null;
  const endsAt = clock && clock.cycle.phase !== 'off' ? clock.cycle.endsAt : null;
  const alerting = due !== null && !open && seenDue !== endsAt;
  const label = view?.label ?? (cycleError ? '专注循环未读取，点击重试' : '正在读取专注循环');

  const close = (restore: boolean) => { setOpen(false); setEditing(false); if (restore) trigger.current?.focus(); };
  const startEditing = () => { discard.current = false; setEditing(true); };
  /** 面板关闭前先让输入框失焦，未提交的时长照常保存。 */
  const saveInput = () => { if (panel.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur(); };
  const stopEditing = () => { setEditing(false); panel.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const outside = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      saveInput();
      close(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      if (editingRef.current) { discard.current = true; stopEditing(); }
      else close(true);
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true); };
  }, [open]);

  useEffect(() => { if (open && due) setSeenDue(endsAt); }, [open, due !== null, endsAt]);

  // 到点后选定下一步即收起面板；关闭循环或正在调整时长时保留。
  const wasDue = useRef(false);
  useEffect(() => {
    if (wasDue.current && !due && open && !editing && phase !== 'off') close(panel.current?.contains(document.activeElement) ?? false);
    wasDue.current = due !== null;
  }, [due !== null]);

  // 开启或关闭循环会移除刚点过的按钮，此时把焦点留在面板内；其他情况不移动焦点。
  useEffect(() => { if (document.activeElement === document.body) panel.current?.focus(); }, [phase]);

  return <div className="focus-cycle" ref={root} onBlur={(event) => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) close(false);
  }}>
    {alerting && <div className="focus-cycle-ripples" data-tone={phase} aria-hidden="true">
      {Array.from({ length: phase === 'focus' ? 2 : 3 }, (_, index) => <i key={index} style={{ '--i': index } as CSSProperties} />)}
      <i className="loop" />
    </div>}
    <span className="sr-only" role="status">{due && `${PHASE_LABELS[due.phase]}时间到，可以开始${PHASE_LABELS[NEXT_PHASE[due.phase]]}`}</span>
    <Tooltip content={label} align="end">
      <button ref={trigger} type="button" className="focus-cycle-button" data-phase={phase} data-tone={phase} data-ending={counting?.ending || undefined} data-due={due !== null || undefined}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => { if (!view) void store.refreshCycle(); else if (open) close(false); else setOpen(true); }}>
        {counting && <svg className="focus-cycle-ring" viewBox="0 0 28 28" aria-hidden="true">
          <circle className="track" cx="14" cy="14" r={RING_RADIUS} />
          <circle className="bar" cx="14" cy="14" r={RING_RADIUS} strokeDasharray={RING_LENGTH} strokeDashoffset={RING_LENGTH * (1 - counting.progress)} />
        </svg>}
        <Glyph className="focus-cycle-glyph">{GLYPHS[phase]}</Glyph>
      </button>
    </Tooltip>
    {open && view && clock && <section ref={panel} id={id} className="focus-cycle-panel" role="dialog" aria-label="专注循环" tabIndex={-1}>
      <FocusCyclePanel view={view} minutes={clock.cycle.minutes} error={cycleError} store={store} editing={editing}
        discard={discard} onEdit={startEditing} onDone={stopEditing} />
      <TodayTotal onOpen={() => { saveInput(); close(true); onOpenTime(); }} />
    </section>}
  </div>;
}

function FocusCyclePanel({ view, minutes, error, store, editing, discard, onEdit, onDone }: {
  view: FocusView; minutes: FocusCycle['minutes']; error: string; store: TaskRequestsStore;
  editing: boolean; discard: { readonly current: boolean }; onEdit: () => void; onDone: () => void;
}) {
  const off = view.phase === 'off';
  const next = view.phase !== 'off' && view.due ? NEXT_PHASE[view.phase] : null;
  const settings = <MiniButton label="调整时长" tip={editing ? '完成' : '调整时长'} pressed={editing} onClick={editing ? onDone : onEdit}>
    <path d="M4 7h9M19 7h1M4 17h1M11 17h9" /><circle cx="16" cy="7" r="3" /><circle cx="8" cy="17" r="3" />
  </MiniButton>;

  return <>
    {view.phase === 'off' ? <div className="focus-cycle-off">
      <header><strong>{view.label}</strong>{settings}</header>
      <button type="button" className="focus-cycle-enable" onClick={() => void store.control({ action: 'enable' })}>开启</button>
    </div> : <div className="focus-cycle-now">
      {view.due ? <div className="focus-cycle-due"><strong>{PHASE_LABELS[view.phase]}时间到</strong><span>{view.since}</span></div>
        : <div className="focus-cycle-time" role="timer" aria-label="剩余时间">{formatCountdown(view.seconds)}</div>}
      <div className="focus-cycle-actions">
        <div className="focus-cycle-minis">
          {settings}
          <MiniButton label="关闭循环" tip="关闭循环" onClick={() => void store.control({ action: 'disable' })}><path d="M12 3v9M18.4 6.6a9 9 0 1 1-12.8 0" /></MiniButton>
        </div>
        <button type="button" className="focus-cycle-extend" onClick={() => void store.control({ action: 'extend' })}>+5 分钟</button>
      </div>
    </div>}
    {error && <p className="focus-cycle-error" role="alert">{error}</p>}
    {(editing || !off) && <div className="focus-cycle-phases">
      {FOCUS_PHASES.map((phase, index) => <Fragment key={phase}>
        {editing ? <label data-current={phase === view.phase || undefined}>
          <Glyph>{GLYPHS[phase]}</Glyph>{PHASE_LABELS[phase]}
          <MinutesInput phase={phase} value={minutes[phase]} autoFocus={index === 0} store={store} discard={discard} onDone={onDone} />
        </label> : <button type="button" aria-current={!next && phase === view.phase ? 'step' : undefined}
          data-next={phase === next || undefined} data-tone={phase === next ? phase : undefined} onClick={() => void store.control({ action: 'enter', phase })}>
          <Glyph>{GLYPHS[phase]}</Glyph>{phase === next && '开始'}{PHASE_LABELS[phase]}
        </button>}
      </Fragment>)}
    </div>}
  </>;
}

/** 今日流动时间，整行点击打开统计；读取失败也可进入统计页重试。 */
function TodayTotal({ onOpen }: { onOpen: () => void }) {
  const { view } = useFocusTime(true);
  const total = 'data' in view ? formatMinutes(dayMinutes(view.data.daily.at(-1)!).flow) : null;
  const text = total ?? (view.status === 'loading' ? '—' : '未读取');
  return <button type="button" className="focus-cycle-today" onClick={onOpen}
    aria-label={`今日流动时间${total ? ` ${total}` : view.status === 'loading' ? '正在读取' : '未读取'}，查看统计`}><span>今日</span><span>{text}</span></button>;
}

function MiniButton({ label, tip, pressed, onClick, children }: { label: string; tip: string; pressed?: boolean; onClick: () => void; children: ReactNode }) {
  return <Tooltip content={tip}>
    <button type="button" className="focus-cycle-mini" aria-label={label} aria-pressed={pressed} onClick={onClick}><Glyph>{children}</Glyph></button>
  </Tooltip>;
}

/** 失焦或回车即存当前字段；无效输入恢复原值，未改动不提交。其他窗口的修改不覆盖正在输入的内容。 */
function MinutesInput({ phase, value, autoFocus, store, discard, onDone }: {
  phase: FocusPhase; value: number; autoFocus: boolean; store: TaskRequestsStore; discard: { readonly current: boolean }; onDone: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => { if (autoFocus) input.current?.select(); }, [autoFocus]);

  const save = async () => {
    if (draft === null || discard.current) return;
    const next = parseMinutes(draft);
    if (next !== null && next !== value) await store.control({ action: 'setMinutes', phase, minutes: next });
    // 保存期间若又继续输入，保留新的内容。
    setDraft((current) => current === draft ? null : current);
  };

  return <input ref={input} inputMode="numeric" maxLength={3} aria-label={`${PHASE_LABELS[phase]}时长，分钟`} value={draft ?? String(value)}
    onChange={(event) => setDraft(event.target.value)} onBlur={() => void save()}
    onKeyDown={(event) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.currentTarget.blur();
      onDone();
    }} />;
}
