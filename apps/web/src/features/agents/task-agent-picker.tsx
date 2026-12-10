import { Bot } from 'lucide-react';
import { DEFAULT_AGENT_ID, type AgentList } from '@multivac/contracts';
import { TaskFilter } from '../tasks/task-filter.js';
import { THINKING_LEVEL_LABELS } from '../models/model-profile-view.js';
import { agentName, useAgents } from './use-agents.js';

/** 可被任务选用的智能体（协调者是固定配置，不出现在选择里）。 */
export function executableAgents(list: AgentList) {
  return list.agents.filter((agent) => !agent.fixed);
}

/**
 * 确认时核对智能体；模型待核对时默认阻止确认，允许创建的情况仍须在启动时通过准入。
 */
export function taskAgentBlocker(list: AgentList | null, agentId: string, allowModelReview = false): string | null {
  if (!list) return '正在读取执行智能体…';
  const agent = executableAgents(list).find((item) => item.agentId === agentId);
  if (!agent) return '所选执行智能体已不存在，请改选。';
  if (!allowModelReview && list.modelStates[agentId]?.status === 'review') return `执行智能体「${agent.name}」的模型待核对，不能以它执行，请改选或到设置 · 智能体修复。`;
  return null;
}

/** 所选智能体的模型与推理等级摘要；模型待核对时写明原因。 */
function ModelSummary({ list, agentId }: { list: AgentList; agentId: string }) {
  const agent = list.agents.find((item) => item.agentId === agentId);
  const state = list.modelStates[agentId];
  if (!agent || !state) return null;
  if (state.status === 'review') return <small className="receipt-agent-summary review">模型待核对：{state.message ?? '模型当前不可用。'}</small>;
  const model = state.status === 'default' ? '跟随全局默认模型' : state.modelName ?? '已选模型';
  const thinking = agent.thinkingLevel ? THINKING_LEVEL_LABELS[agent.thinkingLevel] : '模型默认';
  return <small className="receipt-agent-summary">{model} · 推理：{thinking}</small>;
}

/**
 * 新建任务时选择执行智能体，下方显示所选智能体的模型与推理等级。
 * 智能体只是执行配置，不改变权限边界，卡上不展示指令。
 */
export function TaskAgentPicker({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (agentId: string) => void }) {
  const list = useAgents();
  const agents = list ? executableAgents(list) : [];
  const missing = list !== null && !agents.some((agent) => agent.agentId === value);
  return (
    <span className="receipt-agent-field">
      <TaskFilter label="执行智能体" name="执行智能体" icon={Bot} appearance="field" className="compact-select receipt-agent" value={value} disabled={disabled || !list}
        options={[
          ...(!list ? [{ id: value, label: agentName(null, value) }] : []),
          ...(missing ? [{ id: value, label: '已删除的智能体', disabled: true }] : []),
          ...agents.map((agent) => ({ id: agent.agentId, label: agent.name })),
        ]}
        onChange={onChange} />
      {list && <ModelSummary list={list} agentId={value} />}
    </span>
  );
}

/** 远程访问读不到智能体列表：只显示卡上的默认选择，更换要回到本机。 */
export function RemoteTaskAgent({ value, explicit }: { value: string; explicit: boolean }) {
  return <>{value === DEFAULT_AGENT_ID ? '通用执行' : explicit ? '提议指定的智能体' : '新任务或父任务的默认智能体'}<small className="receipt-agent-summary">在本机的确认卡上可以更换执行智能体。</small></>;
}
