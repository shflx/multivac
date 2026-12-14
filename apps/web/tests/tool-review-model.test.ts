import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelSettingsSnapshot } from '@multivac/contracts';
import {
  buildToolReviewModelView,
  toolReviewModelFromOption,
  UNCONFIGURED_REVIEW_MODEL_OPTION_ID,
} from '../src/features/preferences/tool-review-model.js';

function profile(profileId: string, displayName: string, modelId: string) {
  return {
    profileId, displayName, provider: 'openai', modelId, protocol: 'openai-responses', endpoint: null, reasoning: 'auto',
    capabilities: { source: 'pi-catalog', input: ['text'], contextWindow: 128_000, maxOutputTokens: 16_384, reasoning: false, thinkingLevels: ['off'] },
  };
}

function snapshot(): ModelSettingsSnapshot {
  return {
    revision: 1,
    defaultProfileId: 'main',
    profiles: [profile('main', '主力模型', 'gpt-5'), profile('mini', '轻量模型', 'gpt-5-mini'), profile('broken', '未认证模型', 'x')],
    availability: [
      { profileId: 'main', authenticated: true, available: true, authenticationType: 'api_key', reason: null, message: null },
      { profileId: 'mini', authenticated: true, available: true, authenticationType: 'api_key', reason: null, message: null },
      { profileId: 'broken', authenticated: false, available: false, authenticationType: null, reason: 'AUTH_MISSING', message: '未配置凭据' },
    ],
  } as unknown as ModelSettingsSnapshot;
}

test('工具审核模型：首项为未配置，不提供回退项；选项值与偏好字段互转', () => {
  const view = buildToolReviewModelView(null, snapshot());
  assert.equal(view.value, UNCONFIGURED_REVIEW_MODEL_OPTION_ID);
  assert.deepEqual(view.options.map((option) => option.label), ['未配置', '主力模型', '轻量模型', '未认证模型（不可用）']);
  assert.equal(view.warning, null);
  assert.equal(toolReviewModelFromOption(''), null);
  assert.equal(toolReviewModelFromOption('mini'), 'mini');
  assert.equal(buildToolReviewModelView('mini', snapshot()).value, 'mini');
});

test('工具审核模型：所选模型已移除时保留失效占位并提示交给你审核', () => {
  const view = buildToolReviewModelView('gone', snapshot());
  assert.equal(view.value, 'gone');
  assert.equal(view.options[1]?.id, 'gone');
  assert.equal(view.options[1]?.disabled, true);
  assert.match(view.warning ?? '', /已被移除，申请将交给你审核/);
});

test('工具审核模型：所选模型不可用时提示交给你审核，不回退', () => {
  const view = buildToolReviewModelView('broken', snapshot());
  assert.equal(view.options.find((option) => option.id === 'broken')?.disabled, true);
  assert.match(view.warning ?? '', /「未认证模型」当前不可用，申请将交给你审核/);
});

test('工具审核模型：模型配置读取中不提示失效', () => {
  const view = buildToolReviewModelView('mini', null);
  assert.equal(view.warning, null);
  assert.equal(view.options[1]?.disabled, true);
});
