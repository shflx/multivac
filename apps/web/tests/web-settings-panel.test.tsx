import assert from 'node:assert/strict';
import test from 'node:test';
import { Check } from 'typebox/value';
import { UpdateWebSettingsSchema } from '@multivac/contracts';

test('网页面板可单独启用或保持启用并清除独立密钥', () => {
  const save = { commandId: 'save', revision: 0, enabled: true, provider: 'deepseek' };
  assert.ok(Check(UpdateWebSettingsSchema, save));
  assert.ok(Check(UpdateWebSettingsSchema, { ...save, clearKey: true }));
});
