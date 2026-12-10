import assert from 'node:assert/strict';
import test from 'node:test';
import { COORDINATOR_AGENT_ID, DEFAULT_AGENT_ID, type AgentList } from '@multivac/contracts';
import { buildDefaultTaskAgentView } from '../src/features/preferences/default-task-agent.js';

const agents: AgentList = {
  agents: [
    { agentId: COORDINATOR_AGENT_ID, name: '协调者', fixed: true },
    { agentId: DEFAULT_AGENT_ID, name: '通用执行', fixed: false },
    { agentId: 'writer', name: '写作', fixed: false },
  ].map(agent => ({ ...agent, description: '', instructions: '', delegable: false, modelProfileId: null, thinkingLevel: null, revision: 1, createdAt: 'now', updatedAt: 'now' })),
  modelStates: { writer: { status: 'review', modelName: null, message: '模型已删除' } },
  coordinatorTools: [],
};

test('默认通用执行；不列出协调者，模型待核对的智能体仍可作为默认值', () => {
  assert.deepEqual(buildDefaultTaskAgentView(null, agents), {
    value: DEFAULT_AGENT_ID,
    options: [{ id: DEFAULT_AGENT_ID, label: '通用执行（默认）' }, { id: 'writer', label: '写作', description: '模型待核对，启动前须修复' }],
    warning: null,
  });
  assert.equal(buildDefaultTaskAgentView('writer', agents).value, 'writer');
});

test('列表加载中保留已选值；智能体缺失时保留明确提示', () => {
  const pending = buildDefaultTaskAgentView('removed', null);
  assert.equal(pending.value, 'removed');
  assert.equal(pending.warning, null);
  const missing = buildDefaultTaskAgentView('removed', agents);
  assert.equal(missing.value, 'removed');
  assert.deepEqual(missing.options[1], { id: 'removed', label: '已删除的智能体', disabled: true });
  assert.match(missing.warning ?? '', /不存在.*通用执行/);
});
