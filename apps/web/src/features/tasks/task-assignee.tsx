import { DEFAULT_AGENT_ID, type AgentList, type Task } from '@multivac/contracts';
import { agentName } from '../agents/use-agents.js';

/** 任务行的处理方：只标记例外的处理方，默认智能体不显示，保持列表简洁。 */
export function TaskAssignee({ task, agents }: { task: Task; agents: AgentList | null }) {
  if (task.humanOnly) return <small className="task-mark">我来处理</small>;
  if ((task.agentId ?? DEFAULT_AGENT_ID) === DEFAULT_AGENT_ID) return null;

  const name = agentName(agents, task.agentId);
  return <span className="task-card-assignee agent" role="img" aria-label={`执行智能体：${name}`} title={`执行智能体：${name}`}>{Array.from(name)[0]}</span>;
}
