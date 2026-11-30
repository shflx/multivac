import { useEffect, useState } from 'react';
import { ListTodo } from 'lucide-react';
import { Type } from 'typebox';
import { TaskSchema } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';
import { ObjectLink } from '../assistant/object-links.js';
import { useTasks } from './tasks-provider.js';
import { agentName, useAgents } from '../agents/use-agents.js';
import { TASK_STATUS_LABELS } from './task-event-presentation.js';

const ResponseSchema = Type.Object({ task: TaskSchema }, { additionalProperties: false });
export function SessionTaskLink({ sessionId }: { sessionId: string }) {
  const [taskId, setTaskId] = useState<string | null>(null);
  const { store, tasks } = useTasks();
  const agents = useAgents();
  useEffect(() => {
    let current = true;
    void fetchJson(`/api/task-session/${encodeURIComponent(sessionId)}`, undefined, ResponseSchema).then(({ task }) => { if (current) { store?.apply(task); setTaskId(task.taskId); } }).catch(() => undefined);
    return () => { current = false; };
  }, [sessionId, store]);
  const task = tasks.find((item) => item.taskId === taskId);
  if (!task) return null;
  return (
    <div className="session-task-link">
      <ListTodo className="session-task-icon" aria-hidden="true" />
      <ObjectLink target={{ kind: 'task', id: task.taskId }}>{task.title}</ObjectLink>
      <span className="session-task-sep" aria-hidden="true">·</span>
      <span className="session-task-agent">{agentName(agents, task.agentId)}</span>
      <span className="session-task-sep" aria-hidden="true">·</span>
      <span className={`session-task-status ${task.status}`} title={task.reason || undefined}>
        {TASK_STATUS_LABELS[task.status]}
      </span>
    </div>
  );
}
