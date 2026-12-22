import assert from 'node:assert/strict';
import test from 'node:test';
import { Check } from 'typebox/value';
import {
  DEFAULT_PREFERENCES,
  PreferencesSchema,
  SESSION_ARCHIVE_ENTRY_LIST_LIMIT,
  SessionArchivePreviewSchema,
  SessionRestoreResultSchema,
  TempDirectoryUsageSchema,
  UpdatePreferencesSchema,
} from '../src/index.js';

const temp = { kind: 'session-temp', path: '/Users/me/Multivac/sessions/2026-09-28-调研-abcd1234' };

test('偏好：临时目录保留 7 / 30 / 90 天或从不，默认 30 天；更新只接受已知字段且至少一项', () => {
  assert.deepEqual(DEFAULT_PREFERENCES, {
    tempRetentionDays: 30,
    workTurnMillis: 21_600_000,
    workTurnOutputBytes: 16_777_216,
    toolReviewModelProfileId: null,
    taskBudgetMillis: 6 * 3_600_000,
    executionDiagnosticsEnabled: true,
    showDailyQuote: false,
    sessionSummaryModelProfileId: null,
    defaultTaskAgentId: null,
  });
  for (const days of [7, 30, 90, null]) {
    assert.equal(Check(PreferencesSchema, { tempRetentionDays: days }), true);
    assert.equal(Check(UpdatePreferencesSchema, { tempRetentionDays: days }), true);
  }
  for (const days of [0, 14, -1, '30', undefined]) assert.equal(Check(PreferencesSchema, { tempRetentionDays: days }), false);
  assert.equal(Check(UpdatePreferencesSchema, {}), false);
  assert.equal(Check(UpdatePreferencesSchema, { tempRetentionDays: 30, autoArchive: '3d' }), false);
});

test('执行诊断偏好只接受布尔值，缺失字段兼容旧偏好响应', () => {
  for (const enabled of [true, false]) {
    assert.equal(Check(UpdatePreferencesSchema, { executionDiagnosticsEnabled: enabled }), true);
    assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30, executionDiagnosticsEnabled: enabled }), true);
  }
  for (const enabled of ['true', 'false', 0, 1, null]) assert.equal(Check(UpdatePreferencesSchema, { executionDiagnosticsEnabled: enabled }), false);
  assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30 }), true);
});

test('每日一句开关只接受布尔值，兼容未带该字段的旧偏好', () => {
  for (const enabled of [true, false]) {
    assert.equal(Check(UpdatePreferencesSchema, { showDailyQuote: enabled }), true);
    assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30, showDailyQuote: enabled }), true);
  }
  for (const value of ['true', 'false', 0, 1, null]) assert.equal(Check(UpdatePreferencesSchema, { showDailyQuote: value }), false);
  assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30 }), true);
});

test('会话摘要模型接受合法配置 ID 或 null，兼容未带该字段的旧偏好', () => {
  for (const profileId of [null, 'fast-mini', 'openai.gpt-4.1:mini_1']) {
    assert.equal(Check(UpdatePreferencesSchema, { sessionSummaryModelProfileId: profileId }), true);
    assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30, sessionSummaryModelProfileId: profileId }), true);
  }
  for (const invalid of ['', ' fast', '-bad', 'openai/gpt-4.1', 'a'.repeat(129), 123, true]) {
    assert.equal(Check(UpdatePreferencesSchema, { sessionSummaryModelProfileId: invalid }), false);
  }
  assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30 }), true);
});

test('默认任务智能体接受智能体 ID 或 null，兼容未带该字段的旧偏好', () => {
  for (const defaultTaskAgentId of [null, 'general', 'agent:writing']) {
    assert.equal(Check(UpdatePreferencesSchema, { defaultTaskAgentId }), true);
    assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30, defaultTaskAgentId }), true);
  }
  for (const defaultTaskAgentId of ['', 'bad/id', 'a'.repeat(129), 123]) {
    assert.equal(Check(UpdatePreferencesSchema, { defaultTaskAgentId }), false);
  }
  assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30 }), true);
});

test('临时目录占用、归档前核对与恢复结果的结构', () => {
  assert.equal(Check(TempDirectoryUsageSchema, { directories: 2, bytes: 1024, truncated: false, measuredAt: '2026-09-28T08:00:00.000Z' }), true);
  assert.equal(Check(TempDirectoryUsageSchema, { directories: -1, bytes: 0, truncated: false, measuredAt: 'x' }), false);

  const preview = { sessionId: 's-1', workingDirectory: temp, files: { total: 1, names: ['a.md'] }, tempRetentionDays: 30 };
  assert.equal(Check(SessionArchivePreviewSchema, preview), true);
  assert.equal(Check(SessionArchivePreviewSchema, { ...preview, files: null, tempRetentionDays: null }), true);
  const tooMany = Array.from({ length: SESSION_ARCHIVE_ENTRY_LIST_LIMIT + 1 }, (_, index) => `f-${index}`);
  assert.equal(Check(SessionArchivePreviewSchema, { ...preview, files: { total: tooMany.length, names: tooMany } }), false);

  const session = {
    sessionId: 's-1', title: '调研', kind: 'work', workspaceId: 'default', createdAt: '2026-09-28T08:00:00.000Z',
    archivedAt: null, parentSessionId: null, originText: null, workingDirectory: temp,
  };
  assert.equal(Check(SessionRestoreResultSchema, { session, trashedDirectory: null }), true);
  assert.equal(Check(SessionRestoreResultSchema, {
    session, trashedDirectory: { trashedAt: '2026-10-28T08:00:00.000Z', trashPath: '/Users/me/.Trash/2026-09-28-调研-abcd1234' },
  }), true);
  assert.equal(Check(SessionRestoreResultSchema, session), false);
});

test('工作会话额度只接受指定时长和输出字节档位', () => {
  for (const workTurnMillis of [1_800_000, 7_200_000, 21_600_000, 86_400_000]) {
    for (const mb of [4, 16, 64]) {
      const patch = { workTurnMillis, workTurnOutputBytes: mb * 1024 * 1024 };
      assert.ok(Check(UpdatePreferencesSchema, patch));
      assert.ok(Check(PreferencesSchema, { tempRetentionDays: 30, ...patch }));
    }
  }
  for (const key of ['workTurnMillis', 'workTurnOutputBytes']) {
    for (const value of [0, 1, 3600000, 4000000, '1800000', '4194304', null, false]) {
      assert.equal(Check(UpdatePreferencesSchema, { [key]: value }), false);
      assert.equal(Check(PreferencesSchema, { tempRetentionDays: 30, [key]: value }), false);
    }
  }
});
