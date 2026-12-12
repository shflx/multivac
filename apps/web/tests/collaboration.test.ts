import assert from 'node:assert/strict';
import test from 'node:test';
import type { SubagentListItem } from '@multivac/contracts';
import { batches, collaboration, partition, statusLabel } from '../src/features/subagents/collaboration.js';

function child(id: string, fields: Partial<SubagentListItem> = {}): SubagentListItem {
  return {
    id, sessionId: `child:${id}`, parentSessionId: 'work', parentTitle: '会话', parentCommandId: 'turn',
    parentToolCallId: `call:${id}`, taskId: null, taskRunId: null, batchId: 'batch', executor: null,
    agent: { agentId: 'a', name: '检查员', description: '', delegable: true, modelProfileId: null, thinkingLevel: null,
      instructions: '', fixed: false, revision: 1, createdAt: 'now', updatedAt: 'now' },
    mode: 'read', goal: '核对内容', reason: '独立核对', deliverable: '结论', writeScope: [], summary: '核对完毕',
    status: 'succeeded', stopConfirmed: true, summaryTruncated: false, outputBytes: 0, elapsedMs: 3000,
    toolCalls: 1, totalTokens: null, currentStep: null, changedFiles: [], commitHashes: [], maxMillis: 30000,
    maxOutputBytes: 1000, createdAt: 'now', startedAt: 'now', endedAt: 'now', ...fields,
  };
}

test('本轮按活动命令而不是子项状态展示，主轮结束仅保留历史锚点上的卡片', () => {
  const items = [child('new'), child('previous', { parentCommandId: 'old' })];
  const project = (active: string | null) => collaboration(items, [
    { kind: 'trace', key: 'old', commandId: 'old', tools: [] },
    { kind: 'trace', key: 'new', commandId: 'turn', tools: [] },
  ], [], active);
  assert.deepEqual(project('turn').current, [items[0]]);
  assert.deepEqual(project('no-delegation').current, []);
  assert.deepEqual(project(null).current, []);
  assert.deepEqual([...project(null).after.values()], [[items[1]], [items[0]]]);
});

test('同目标委派独立保留，不穿过其他批次合并，插入消息按工具调用定位', () => {
  const items = [child('1'), child('2'), child('3', { batchId: 'other' }), child('4')];
  const result = collaboration([...items].reverse(), [
    { kind: 'trace', key: 'early', commandId: 'turn', superseded: true, tools: [{ toolCallId: 'call:1',
      toolName: 'delegate_to_subagent', displayName: '委派', commandId: 'turn', cursor: '1', status: 'succeeded',
      summary: '', detail: null, isError: false, startedAt: 'now', endedAt: 'now', detailState: 'absent', authorization: null }] },
    { kind: 'trace', key: 'late', commandId: 'turn', tools: [] },
  ], [], 'turn');
  assert.deepEqual(batches(result.current).map(group => group.map(item => item.id)), [['1', '2'], ['3'], ['4']]);
  assert.deepEqual(result.after.get(0), [items[0]]);
  assert.deepEqual(result.after.get(1), items.slice(1));
});

test('只有确认停止后才统计终态，所有非成功终态计入失败并保留具体原因类别', () => {
  const failures = (['failed', 'cancelled', 'interrupted', 'exhausted'] as const).map(status => child(status, { status }));
  const pending = child('pending', { status: 'reconcile', stopConfirmed: false });
  const stopping = child('stopping', { status: 'stopping', stopConfirmed: false });
  const succeeded = child('ok');
  assert.deepEqual(partition([...failures, pending, stopping, succeeded]), { running: [pending, stopping], failed: failures, completed: [succeeded] });
  assert.deepEqual([...failures, pending, stopping].map(statusLabel), ['失败', '已取消', '已中断', '额度耗尽', '停止待核对', '停止中']);
});
