import assert from 'node:assert/strict';
import test from 'node:test';
import { entrySchema, memoSchema, openDailyDraft } from '../src/data/mobile-daily.js';

function memory() {
  const records = new Map<string, string>();
  return {
    getItem(key: string) { return records.get(key) ?? null; },
    setItem(key: string, value: string) { records.set(key, value); },
    removeItem(key: string) { records.delete(key); },
  };
}

const draft = { title: '', date: null, time: null, deadline: null, important: false, projectId: null, source: null };

test('录入和预览一起恢复，保留未完成的编辑；跨日只核对，不覆盖原文', () => {
  const storage = memory();
  const open = (day: string) => openDailyDraft(storage, 'entry:today', day, entrySchema);
  const value = {
    text: '  明天确认\n', patch: { important: true },
    preview: { rows: [{ id: 0, item: draft, review: ['quote' as const], quote: '明天', editing: true, selected: false, deadlineTime: '' }], skipped: 2 },
  };
  open('2026-04-02').save(value);
  assert.deepEqual(open('2026-04-02').value, value);
  assert.equal(openDailyDraft(storage, 'entry:undated', '2026-04-02', entrySchema).value, null);
  const next = open('2026-04-03');
  assert.equal(next.conflict, true);
  assert.deepEqual(next.value, value);
  next.save(null);
  assert.deepEqual(open('2026-04-02').value, value);
  next.clear();
  assert.equal(open('2026-04-03').value, null);
});

test('便签隔离事项和修订号，内容包括未确认子项', () => {
  const storage = memory();
  const open = (id: string, version: string) => openDailyDraft(storage, `memo:${id}`, version, memoSchema);
  const value = { draft, note: '记录', checklist: [{ text: '核对', done: true }], newItemText: '待补' };
  open('a', '5').save(value);
  assert.equal(open('b', '5').value, null);
  assert.equal(open('a', '5').conflict, false);
  const conflict = open('a', '6');
  assert.equal(conflict.conflict, true);
  conflict.save({ ...value, note: '错误覆盖' });
  assert.deepEqual(open('a', '5').value, value);
});

test('迟到的成功回调不能清除重新打开后修改的草稿', () => {
  const storage = memory();
  const open = () => openDailyDraft(storage, 'entry:today', '1', entrySchema);
  const old = open();
  old.save({ text: '旧', patch: {}, preview: null });
  const latest = open();
  latest.save({ text: '新', patch: {}, preview: null });
  assert.equal(old.current(), false);
  old.clear();
  assert.equal(open().value?.text, '新');
  latest.clear();
  assert.equal(open().value, null);
});

test('浏览器不保存，损坏的存储不进入编辑器', () => {
  const browser = openDailyDraft(null, 'entry:today', '1', entrySchema);
  browser.save({ text: '不持久化', patch: {}, preview: null });
  assert.equal(browser.value, null);
  const storage = memory();
  for (const invalid of ['{', '{"baseline":"1","value":{"note":3}}']) {
    storage.setItem('daily:memo:a', invalid);
    assert.equal(openDailyDraft(storage, 'memo:a', '1', memoSchema).value, null);
  }
});
