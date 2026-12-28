import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, CheckCircle2, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react';
import { TaskDetailSchema, SubagentPageSchema, type SubagentListItem, type SubagentPage } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';
import { Tooltip } from '../../components/tooltip.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { SUBAGENT_STATES as states, formatElapsed } from './subagent-labels.js';
import { isNested, levelNote, subagentHeading } from './subagent-tree.js';
import type { TaskFacts } from './collaboration.js';
import { readHistory, taskRunReader } from './collaboration-data.js';
import './subagents.css';

const elapsed = (item: SubagentListItem) => formatElapsed(item.elapsedMs);
/** rootSessionId 一次读取该会话的两层委派；第二层变化时服务端也会以根会话发出事件。 */
type Filter = { rootSessionId?: string; taskId?: string; activeOnly?: boolean; active?: boolean; limit?: number; history?: boolean };

/** 每个查看现场只订阅一次；事件合并刷新，重连及定期补读都只读事实。 */
export function useSubagents({ rootSessionId, taskId, activeOnly, active = true, limit = 20, history = false }: Filter) {
  const key = JSON.stringify({ rootSessionId, taskId, activeOnly });
  const [snapshot, setSnapshot] = useState<{ key: string; page: SubagentPage } | null>(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const previous = useRef<SubagentPage | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async (nextOffset = 0) => {
    if (!active) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const params = new URLSearchParams(JSON.parse(key) as Record<string, string>); params.set('limit', String(limit));
    try {
      const read = (offset: number) => {
        params.set('offset', String(offset));
        return fetchJson(`/api/subagents?${params}`, { signal: controller.signal }, SubagentPageSchema);
      };
      const page = history ? await readHistory(read, previous.current) : await read(nextOffset);
      if (history && !controller.signal.aborted) previous.current = page;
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
    if (event.type === 'workbench.connected' || event.type === 'subagent.changed' && (!rootSessionId || event.parentSessionId === rootSessionId) && (!taskId || event.taskId === taskId)) void refresh(offset);
  });
  return { page: snapshot?.key === key ? snapshot.page : null, error, offset, refresh };
}

export function useTaskRunDetail(taskId: string | null, sessionId: string) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; detail: TaskFacts } | null>(null);
  const reader = useRef<ReturnType<typeof taskRunReader> | null>(null);
  useEffect(() => {
    setSnapshot(null);
    if (!taskId) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const current = taskRunReader(
      signal => fetchJson(`/api/tasks/${encodeURIComponent(taskId)}`, { signal }, TaskDetailSchema),
      detail => {
        clearTimeout(retry);
        setSnapshot(detail ? { sessionId, detail } : null);
        if (!detail) retry = setTimeout(current.refresh, 5000);
      },
    );
    reader.current = current;
    void current.refresh();
    return () => { clearTimeout(retry); current.stop(); reader.current = null; };
  }, [taskId, sessionId]);
  useOptionalWorkbenchEvents(event => {
    if (event.type === 'workbench.connected' || (event.type === 'task.changed' && event.task.taskId === taskId)) {
      if (event.type === 'task.changed' && event.task.currentRunId !== snapshot?.detail.task.currentRunId) setSnapshot(null);
      void reader.current?.refresh();
    }
  });
  return snapshot?.sessionId === sessionId && snapshot.detail.task.taskId === taskId ? snapshot.detail : null;
}

/** 一次委派动作的卡片：第二层缩进列在所属第一层之下，每项展示实际状态，点击打开对应的只读过程。 */
export function SubagentGroupCard({ items, onOpen }: { items: readonly SubagentListItem[]; onOpen: (item: SubagentListItem) => void }) {
  const running = items.filter(item => !item.stopConfirmed).length;
  const nestedCount = items.filter(isNested).length;
  // 单项委派不需要分组标题；多项才说明数量。
  const titled = items.length > 1;
  return <section className="subagent-group" aria-label="子智能体委派">
    {titled && <header><Bot aria-hidden="true" /><span>子智能体 · {items.length} 项{nestedCount > 0 && `（含第二层 ${nestedCount} 项）`}{running ? ` · ${running} 项处理中` : ''}</span></header>}
    {items.map(item => {
      const done = item.stopConfirmed;
      const heading = subagentHeading(item);
      const level = levelNote(item, items);
      const Icon = !done ? LoaderCircle : item.status === 'succeeded' ? CheckCircle2 : CircleAlert;
      return <div className={`subagent-item ${item.status}${level ? ' nested' : ''}`} key={item.id}>
        <Tooltip content={level ? `${level}：${item.goal}` : item.goal}><button type="button" className="subagent-open" aria-label={`查看子智能体过程：${heading}${level && `，${level}`}`} aria-haspopup="dialog" onClick={() => onOpen(item)}>
          <Icon className={done ? '' : 'spin'} aria-hidden="true" />
          <span className="subagent-item-main">
            <strong>{heading}</strong>
            <small>{level && '第二层 · '}{titled ? '' : '子智能体 · '}{item.agent.name} · {!done && item.currentStep ? item.currentStep : `${elapsed(item)} · ${item.toolCalls} 次工具`}</small>
          </span>
          {item.status !== 'succeeded' && <span className="subagent-item-state">{states[item.status]}</span>}
          <ChevronRight aria-hidden="true" />
        </button></Tooltip>
      </div>;
    })}
  </section>;
}
