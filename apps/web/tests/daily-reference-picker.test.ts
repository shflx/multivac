import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceDailyTrigger, consumeDailyTrigger, dailyMatches, dailyTriggerAtSelection } from '../src/features/assistant/daily-reference-query.js';

test('只消费正文中间的 # 筛选片段，并返回原插入位置', () => {
  const trigger = { start: 2, end: 5, query: '测试' };
  const start = advanceDailyTrigger(null, '先 后', '先 #后', 3, true);
  assert.deepEqual(start, { start: 2, end: 3, query: '' });
  assert.deepEqual(advanceDailyTrigger(start, '先 #后', '先 #测试后', 5, false), trigger);
  const input = { value: '先 #测试后', selectionStart: 5, selectionEnd: 5 };
  assert.deepEqual(consumeDailyTrigger(input, trigger), { text: '先 后', caret: 2 });
  assert.equal(consumeDailyTrigger({ ...input, selectionStart: 6, selectionEnd: 6 }, trigger), null);
});

test('筛选无结果或 Esc 后不会因为继续写原文而重开；新输入 # 可以重开', () => {
  const items = [{ id: 'a', title: 'Alpha 测试' }, { id: 'b', title: 'Beta 测试' }];
  assert.deepEqual(dailyMatches(items, [items[1]!], ' 测试 '), [items[0]]);
  assert.deepEqual(dailyMatches(items, [], ' ALPHA '), [items[0]]);
  assert.deepEqual(dailyMatches(items, [], '不匹配'), []);
  assert.equal(advanceDailyTrigger(null, '#不匹配', '#不匹配了', 5, false), null);
  assert.deepEqual(advanceDailyTrigger(null, '#不匹配', '#不匹配#', 5, true), { start: 4, end: 5, query: '' });
  assert.equal(advanceDailyTrigger({ start: 0, end: 3, query: '测试' }, '#测试', '已测试', 1, false), null);
});

test('只有光标仍在原触发词末尾时才能消费触发词', () => {
  const trigger = { start: 2, end: 5, query: '测试' };
  const input = { value: '先 #测试后', selectionStart: 5, selectionEnd: 5 };
  assert.equal(dailyTriggerAtSelection(trigger, input), true);
  assert.equal(dailyTriggerAtSelection(trigger, { ...input, selectionStart: 0, selectionEnd: 0 }), false);
  assert.equal(dailyTriggerAtSelection(trigger, { ...input, selectionEnd: 6 }), false);
  assert.equal(dailyTriggerAtSelection(trigger, { ...input, value: '先 #核对后' }), false);
});
