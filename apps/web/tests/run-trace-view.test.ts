import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatToolDuration,
  runTraceSummaryIconKind,
  shouldClampRunTraceThinking,
  splitToolLabel,
} from '../src/features/assistant/tool-execution.js';

test('formatToolDuration 不足 1 秒显示 <1s，满 1 秒按 M:SS，无效或缺失时间返回 null', () => {
  const start = '2026-10-01T00:00:00.000Z';
  assert.equal(formatToolDuration(start, '2026-10-01T00:00:00.400Z'), '<1s');
  assert.equal(formatToolDuration(start, '2026-10-01T00:00:12.000Z'), '0:12');
  assert.equal(formatToolDuration(start, '2026-10-01T00:01:05.000Z'), '1:05');
  assert.equal(formatToolDuration(start, null), null);
  assert.equal(formatToolDuration(start, '2026-09-30T23:59:59.000Z'), null);
  assert.equal(formatToolDuration('bad', start), null);
});

test('shouldClampRunTraceThinking 仅对超长或多行思考启用行内折叠', () => {
  assert.equal(shouldClampRunTraceThinking('先检查样式令牌是否定义。'), false);
  assert.equal(shouldClampRunTraceThinking('行1\n行2\n行3'), false);
  assert.equal(shouldClampRunTraceThinking('行1\n行2\n行3\n行4'), true);
  assert.equal(shouldClampRunTraceThinking('这是一段很长的思考内容。'.repeat(18)), true);
});

test('splitToolLabel 拆出动作与目标，并仅对非中文目标标记等宽', () => {
  assert.deepEqual(splitToolLabel('读取 PROJECT_CONSTRAINTS.md'), {
    action: '读取',
    target: 'PROJECT_CONSTRAINTS.md',
    isCodeTarget: true,
  });
  assert.deepEqual(splitToolLabel('运行 npm run check -w @multivac/web'), {
    action: '运行',
    target: 'npm run check -w @multivac/web',
    isCodeTarget: true,
  });
  assert.deepEqual(splitToolLabel('查找会话 接口'), {
    action: '查找会话',
    target: '接口',
    isCodeTarget: false,
  });
  assert.equal(splitToolLabel('列出工作区'), null);
  assert.equal(splitToolLabel('title: 整理 MVP 范围'), null);
});

test('runTraceSummaryIconKind 严格区分运行中、等待授权与终态图标，等待授权绝不转圈', () => {
  assert.equal(runTraceSummaryIconKind({ failed: false, cancelled: false, isRunning: true, waitingForAuthorization: false }), 'running');
  assert.equal(runTraceSummaryIconKind({ failed: false, cancelled: false, isRunning: true, waitingForAuthorization: true }), 'awaiting');
  assert.equal(runTraceSummaryIconKind({ failed: true, cancelled: false, isRunning: false, waitingForAuthorization: false }), 'failed');
  assert.equal(runTraceSummaryIconKind({ failed: false, cancelled: true, isRunning: false, waitingForAuthorization: false }), 'none');
  assert.equal(runTraceSummaryIconKind({ failed: false, cancelled: false, isRunning: false, waitingForAuthorization: false }), 'none');
});
