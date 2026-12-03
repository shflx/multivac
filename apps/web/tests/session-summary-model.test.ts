import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelSettingsSnapshot } from '@multivac/contracts';
import {
  buildSessionSummaryModelView,
  FOLLOW_SESSION_MODEL_OPTION_ID,
  sessionSummaryModelFromOption,
} from '../src/features/preferences/session-summary-model.js';

function snapshotFixture(): ModelSettingsSnapshot {
  return {
    revision: 1,
    defaultProfileId: 'main-pro',
    profiles: [
      {
        profileId: 'main-pro',
        displayName: '主力推理模型',
        provider: 'openai',
        modelId: 'gpt-5',
        protocol: 'openai-responses',
        endpoint: null,
        reasoning: 'auto',
        capabilities: {
          source: 'pi-catalog',
          input: ['text'],
          contextWindow: 128_000,
          maxOutputTokens: 16_384,
          reasoning: true,
          thinkingLevels: ['off', 'medium', 'high'],
        },
      },
      {
        profileId: 'fast-mini',
        displayName: '轻量快速模型',
        provider: 'openai',
        modelId: 'gpt-4.1-mini',
        protocol: 'openai-responses',
        endpoint: null,
        reasoning: 'auto',
        capabilities: {
          source: 'pi-catalog',
          input: ['text'],
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          reasoning: false,
          thinkingLevels: ['off'],
        },
      },
      {
        profileId: 'broken-model',
        displayName: '未认证模型',
        provider: 'anthropic',
        modelId: 'claude-haiku',
        protocol: 'anthropic-messages',
        endpoint: null,
        reasoning: 'auto',
        capabilities: {
          source: 'pi-catalog',
          input: ['text'],
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          reasoning: false,
          thinkingLevels: ['off'],
        },
      },
    ],
    availability: [
      { profileId: 'main-pro', authenticated: true, available: true, authenticationType: 'api_key', reason: null, message: null },
      { profileId: 'fast-mini', authenticated: true, available: true, authenticationType: 'api_key', reason: null, message: null },
      { profileId: 'broken-model', authenticated: false, available: false, authenticationType: null, reason: 'AUTH_MISSING', message: '未配置凭据' },
    ],
  };
}

test('默认跟随当前会话模型，列出可用模型并禁用不可用模型', () => {
  const view = buildSessionSummaryModelView(null, snapshotFixture());
  assert.equal(view.value, FOLLOW_SESSION_MODEL_OPTION_ID);
  assert.equal(view.warning, null);
  assert.deepEqual(
    view.options.map((option) => ({ id: option.id, label: option.label, disabled: Boolean(option.disabled) })),
    [
      { id: '', label: '跟随当前会话模型', disabled: false },
      { id: 'main-pro', label: '主力推理模型', disabled: false },
      { id: 'fast-mini', label: '轻量快速模型', disabled: false },
      { id: 'broken-model', label: '未认证模型（不可用）', disabled: true },
    ],
  );
  assert.equal(sessionSummaryModelFromOption(''), null);
  assert.equal(sessionSummaryModelFromOption('fast-mini'), 'fast-mini');
});

test('选中可用模型时无提示；选中的模型不可用或已移除时给出明确回退提示', () => {
  const ready = buildSessionSummaryModelView('fast-mini', snapshotFixture());
  assert.equal(ready.value, 'fast-mini');
  assert.equal(ready.warning, null);

  const unavailable = buildSessionSummaryModelView('broken-model', snapshotFixture());
  assert.equal(unavailable.value, 'broken-model');
  assert.match(unavailable.warning ?? '', /未认证模型.*不可用.*回退到会话模型/);

  const removed = buildSessionSummaryModelView('deleted-profile', snapshotFixture());
  assert.equal(removed.value, 'deleted-profile');
  assert.equal(removed.options[1]?.id, 'deleted-profile');
  assert.equal(removed.options[1]?.disabled, true);
  assert.match(removed.warning ?? '', /已被移除.*回退到会话模型/);
});

test('模型列表尚未加载时保留已选配置 ID，避免回显闪烁成默认', () => {
  const loading = buildSessionSummaryModelView('fast-mini', null);
  assert.equal(loading.value, 'fast-mini');
  assert.equal(loading.warning, null);
  assert.equal(loading.options.length, 2);
  assert.equal(loading.options[1]?.id, 'fast-mini');
});
