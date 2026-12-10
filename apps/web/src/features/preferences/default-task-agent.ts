import { DEFAULT_AGENT_ID, type AgentList } from '@multivac/contracts';
import { executableAgents } from '../agents/task-agent-picker.js';
import type { TaskFilterOption } from '../tasks/task-filter.js';

export function buildDefaultTaskAgentView(defaultAgentId: string | null, list: AgentList | null) {
  const agents = list ? executableAgents(list) : [];
  const value = defaultAgentId ?? DEFAULT_AGENT_ID;
  const missing = list !== null && value !== DEFAULT_AGENT_ID && !agents.some((agent) => agent.agentId === value);
  const options: TaskFilterOption[] = [{ id: DEFAULT_AGENT_ID, label: '通用执行（默认）' }];
  if (value !== DEFAULT_AGENT_ID && (!list || missing)) {
    options.push({ id: value, label: missing ? '已删除的智能体' : '正在读取智能体…', disabled: true });
  }
  for (const agent of agents) {
    if (agent.agentId === DEFAULT_AGENT_ID) continue;
    options.push({ id: agent.agentId, label: agent.name, ...(list?.modelStates[agent.agentId]?.status === 'review' ? { description: '模型待核对，启动前须修复' } : {}) });
  }
  return { value, options, warning: missing ? '已选智能体不存在，新建任务将使用通用执行。' : null };
}
