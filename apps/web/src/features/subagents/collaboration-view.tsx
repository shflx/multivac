import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Bot, ChevronDown, ChevronRight, CircleAlert, CircleCheck, LoaderCircle, X } from 'lucide-react';
import { assistantToolDisplayName, assistantToolInputSummary, type SubagentListItem } from '@multivac/contracts';
import { batches, modes, partition, phase, sections, statusLabel } from './collaboration.js';
import './collaboration.css';

type Props = { items: readonly SubagentListItem[]; open: (id: string) => void };
type BarProps = Props & {
  earlier: readonly SubagentListItem[];
  root: RefObject<HTMLElement | null>;
  mainStatus: string;
  startedAt: string | null | undefined;
};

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

function detail(item: SubagentListItem) {
  const summary = item.summary.trim();
  if (phase(item) === 'completed') return summary || '未记录成果摘要';
  if (phase(item) === 'failed') return `${statusLabel(item)}：${summary || '未记录具体原因'}`;
  if (item.status !== 'running') return [statusLabel(item), summary || item.currentStep].filter(Boolean).join('：');
  if (!item.currentStep) return summary || statusLabel(item);
  const [tool = '', ...args] = item.currentStep.split(' ');
  const input = args.join(' ');
  const text = assistantToolInputSummary(tool, input);
  if (!text) return assistantToolDisplayName(tool);
  return tool === 'bash' ? `执行命令 ${text.replace(/^运行 /, '')}` : text;
}

function Delegations({ items, open }: Props) {
  const now = useClock(items.some(item => item.status === 'running' && !item.stopConfirmed));
  return items.map(item => {
    const state = phase(item);
    const Icon = state === 'running' ? LoaderCircle : state === 'completed' ? CircleCheck : CircleAlert;
    const text = detail(item);
    // 服务端按 createdAt 计时，只在事件时更新 elapsedMs；停止待核对时不能推算仍在执行。
    const live = item.status === 'running' && !item.stopConfirmed ? now - Date.parse(item.createdAt) : 0;
    const time = duration(live > item.elapsedMs ? live : item.elapsedMs);
    const separator = text.indexOf(' ');
    return <button type="button" className={`delegation ${state}`} key={item.id}
      aria-label={`查看子智能体过程：${item.goal}，${item.agent.name}，${statusLabel(item)}`} aria-haspopup="dialog" onClick={() => open(item.id)}>
      <Icon className={`st${state === 'running' ? ' spin' : ''}`} aria-hidden="true" />
      <span>
        <strong className="goal" title={item.goal}>{item.goal}</strong>
        <span className="who"><span title={item.agent.name}>{item.agent.name}</span>
          <span className={`tag ${item.mode}`}>{modes[item.mode]}</span><span className="time-inline">· {time}</span>
        </span>
        <span className="delegation-detail" title={text}>{state === 'running' && separator > 0
          ? <><span className="verb">{text.slice(0, separator)}</span>{text.slice(separator)}</> : text}</span>
      </span>
      <span className="time">{time}</span><ChevronRight className="chev" aria-hidden="true" />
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

export function CollaborationBar({ items, earlier, open, mainStatus, startedAt, root }: BarProps) {
  const [panel, setPanel] = useState<'current' | 'earlier' | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const groups = partition(items);
  const { running, failed } = groups;
  const ended = items.length - running.length;
  const Chevron = panel ? ChevronDown : ChevronRight;
  function close() {
    setPanel(null);
    trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <button type="button" ref={trigger} className="collaboration-bar" aria-expanded={!!panel} aria-controls={panel ? id : undefined}
      onClick={() => setPanel(panel ? null : 'current')}>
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
      <span className="open">{panel ? '收起' : '查看'}<Chevron aria-hidden="true" /></span>
    </button>
    {panel && root.current && createPortal(<>
      <div className="collaboration-scrim" onClick={close} />
      <aside id={id} className="collaboration-panel" aria-label="协作现场"
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
        <div className="grabber" />
        <header><b>协作现场</b><small>{panel === 'current' ? '当前请求' : '更早委派'}</small>
          <button type="button" className="icon-btn" aria-label="关闭协作现场" autoFocus onClick={close}><X /></button>
        </header>
        {panel === 'current' ? <>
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
          {earlier.length > 0 && <div className="panel-foot">本会话更早的 {earlier.length} 项委派 · <button type="button" onClick={() => setPanel('earlier')}>查看</button></div>}
        </> : <div className="panel-body">
          <div className="panel-foot"><button type="button" autoFocus onClick={() => setPanel('current')}><ArrowLeft />返回当前请求</button></div>
          <Delegations items={earlier} open={open} />
        </div>}
      </aside>
    </>, root.current)}
  </>;
}
