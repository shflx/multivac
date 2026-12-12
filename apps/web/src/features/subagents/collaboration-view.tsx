import { useId, useRef, useState } from 'react';
import { Bot, ChevronRight, X } from 'lucide-react';
import type { SubagentListItem } from '@multivac/contracts';
import { batches, modes, partition, phase, sections, statusLabel } from './collaboration.js';
import { formatElapsed } from './subagent-labels.js';
import './collaboration.css';

type Props = { items: readonly SubagentListItem[]; open: (id: string) => void };

function detail(item: SubagentListItem) {
  if (item.stopConfirmed) return item.summary.trim() || (phase(item) === 'failed' ? '未记录具体原因' : '未记录成果摘要');
  if (item.summary.trim()) return item.summary.trim();
  return item.currentStep;
}

function Delegations({ items, open }: Props) {
  return items.map(item => {
    const text = detail(item);
    return <button type="button" className={`delegation ${phase(item)}`} key={item.id}
      aria-label={`查看子智能体过程：${item.goal}`} aria-haspopup="dialog" onClick={() => open(item.id)}>
      <strong title={item.goal}>{item.goal}</strong>
      <span className="delegation-status">{statusLabel(item)}</span>
      <span className="delegation-meta"><span title={item.agent.name}>{item.agent.name}</span>
        · {modes[item.mode]} · {formatElapsed(item.elapsedMs)} · {item.toolCalls} 次工具</span>
      {text && <span className="delegation-detail" title={text}>{text}</span>}
    </button>;
  });
}

function Counts({ groups }: { groups: ReturnType<typeof partition> }) {
  return <>{sections.map(([key, title]) => {
    const count = groups[key].length;
    return count > 0 && <span key={key} className={key}>{title} {count}</span>;
  })}</>;
}

export function DelegationCards({ items, open }: Props) {
  return batches(items).map(group => <section key={group[0]!.id} className="delegation-batch" aria-label="子智能体委派">
    {group.length > 1 && <header>委派 {group.length} 项 <Counts groups={partition(group)} /></header>}
    <Delegations items={group} open={open} />
  </section>);
}

export function CollaborationBar({ items, open, mainStatus }: Props & { mainStatus: string }) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const groups = partition(items);
  function close() {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <button type="button" ref={trigger} className="collaboration-bar" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
      onClick={() => setExpanded(!expanded)}>
      <Bot aria-hidden="true" /><span>主智能体 · {mainStatus}</span>
      <span className="collaboration-counts">子智能体 {items.length} <Counts groups={groups} /></span>
      <ChevronRight aria-hidden="true" />
    </button>
    {expanded && <aside id={id} className="collaboration-panel" aria-label="本轮协作"
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
      <header>本轮协作 · {items.length} 项
        <button type="button" className="icon-button" aria-label="关闭本轮协作" autoFocus onClick={close}><X /></button>
      </header>
      <div>{sections.map(([key, title]) => {
        const group = groups[key];
        return group.length > 0 && <section key={key}>
          <h3 className={key}>{title} {group.length}</h3>
          <Delegations items={group} open={open} />
        </section>;
      })}</div>
    </aside>}
  </>;
}
