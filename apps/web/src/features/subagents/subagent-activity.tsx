import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, CheckCircle2, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react';
import { SubagentPageSchema, type SubagentListItem, type SubagentPage } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { SUBAGENT_STATES as states, formatElapsed } from './subagent-labels.js';
import './subagents.css';

const elapsed = (item: SubagentListItem) => formatElapsed(item.elapsedMs);
type Filter = { parentSessionId?: string; taskId?: string; activeOnly?: boolean; active?: boolean; limit?: number; history?: boolean };

/** 每个查看现场只订阅一次；事件合并刷新，重连及定期补读都只读事实。 */
export function useSubagents({ parentSessionId, taskId, activeOnly, active = true, limit = 20, history = false }: Filter) {
  const key = JSON.stringify({ parentSessionId, taskId, activeOnly });
  const [snapshot, setSnapshot] = useState<{ key: string; page: SubagentPage } | null>(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const previous = useRef<SubagentPage | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async (nextOffset = 0) => {
    if (!active) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const params = new URLSearchParams(JSON.parse(key) as Record<string, string>); params.set('offset', String(nextOffset)); params.set('limit', String(limit));
    try {
      const read = () => fetchJson(`/api/subagents?${params}`, { signal: controller.signal }, SubagentPageSchema);
      let page = await read();
      if (history) {
        // 新委派只从首页插入；与上次记录衔接后可复用已确认结束的历史，避免每次事件全量重读。
        const items = new Map(page.items.map(item => [item.id, item]));
        while (page.nextOffset !== null) {
          const cached = previous.current;
          const start = cached?.items.findIndex(item => item.id === page.items.at(-1)?.id) ?? -1;
          if (cached && start >= 0) {
            const tail = cached.items.slice(start + 1);
            if (items.size + tail.length === page.total && tail.every(item => item.stopConfirmed)) {
              for (const item of tail) items.set(item.id, item);
              break;
            }
          }
          params.set('offset', String(page.nextOffset));
          page = await read();
          for (const item of page.items) items.set(item.id, item);
        }
        page = { ...page, items: [...items.values()], nextOffset: null };
        if (!controller.signal.aborted) previous.current = page;
      }
      if (!controller.signal.aborted) { setSnapshot({ key, page }); setOffset(nextOffset); setError(''); }
    } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '委派读取失败。'); }
  }, [active, key, limit, history]);
  useEffect(() => {
    previous.current = null;
    void refresh(offset);
    if (!active) return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(offset); }, 5000);
    return () => { clearInterval(timer); request.current?.abort(); };
  }, [active, refresh, offset]);
  useOptionalWorkbenchEvents(event => {
    if (event.type === 'workbench.connected' || event.type === 'subagent.changed' && (!parentSessionId || event.parentSessionId === parentSessionId) && (!taskId || event.taskId === taskId)) void refresh(offset);
  });
  return { page: snapshot?.key === key ? snapshot.page : null, error, offset, refresh };
}

/** 一次委派动作的卡片：每项展示实际状态，点击打开对应的只读过程。 */
export function SubagentGroupCard({ items, onOpen }: { items: readonly SubagentListItem[]; onOpen: (item: SubagentListItem) => void }) {
  const running = items.filter(item => !item.stopConfirmed).length;
  // 单项委派不需要分组标题；多项才说明数量。
  const titled = items.length > 1;
  return <section className="subagent-group" aria-label="子智能体委派">
    {titled && <header><Bot aria-hidden="true" /><span>子智能体 · {items.length} 项{running ? ` · ${running} 项处理中` : ''}</span></header>}
    {items.map(item => {
      const done = item.stopConfirmed;
      const heading = item.title?.trim() || item.goal;
      const Icon = !done ? LoaderCircle : item.status === 'succeeded' ? CheckCircle2 : CircleAlert;
      return <div className={`subagent-item ${item.status}`} key={item.id}>
        <button type="button" className="subagent-open" aria-label={`查看子智能体过程：${heading}`} aria-haspopup="dialog" title={item.goal} onClick={() => onOpen(item)}>
          <Icon className={done ? '' : 'spin'} aria-hidden="true" />
          <span className="subagent-item-main">
            <strong>{heading}</strong>
            <small>{titled ? '' : '子智能体 · '}{item.agent.name} · {!done && item.currentStep ? item.currentStep : `${elapsed(item)} · ${item.toolCalls} 次工具`}</small>
          </span>
          {item.status !== 'succeeded' && <span className="subagent-item-state">{states[item.status]}</span>}
          <ChevronRight aria-hidden="true" />
        </button>
      </div>;
    })}
  </section>;
}
