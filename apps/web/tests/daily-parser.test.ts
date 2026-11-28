import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDaily, parseDailyLines, suggestDailyProjects } from '../src/features/daily/daily-parser.js';

const today = '2026-11-23';
const parse = (text: string) => parseDaily(text, today, today, [{ projectId: 'p', name: 'multivac' }]);

test('识别日期、钟点、重点和已有项目，并保留标题', () => {
  const { item, tokens } = parse('明天 10:30 和产品对齐 PRD ! #multivac');
  assert.deepEqual(item, { title: '和产品对齐 PRD', date: '2026-11-24', time: '10:30', kind: 'item', important: true, projectId: 'p', deadline: null, source: null });
  assert.equal(tokens.length, 4);
  assert.equal(parse('3点 开会').item.time, '03:00');
  assert.equal(parse('下午3点 开会').item.time, '15:00');
  assert.equal(parse('15:00 开会').item.time, '15:00');
  assert.equal(parse('周三 开会').item.date, '2026-11-25');
  assert.equal(parse('明天下午3点 开会').item.time, '15:00');
});

test('识别 dev 开发事项，保留未匹配项目和容易误识别的标题', () => {
  for (const prefix of ['dev：', 'dev:', 'DEV:']) {
    const { item } = parse(`${prefix}分块复制丢空行 #multivac`);
    assert.equal(item.kind, 'bug');
    assert.equal(item.title, '分块复制丢空行');
    assert.equal(item.projectId, 'p');
  }
  assert.equal(parse('dev:明天 15:00 支持粘贴截图').item.date, '2026-11-24');
  assert.equal(parse('bug: 旧前缀').item.kind, 'item');
  for (const text of ['讨论 3点建议', '附件 25:00 #未知', '你好!', '保留标题中的  空格']) assert.equal(parse(text).item.title, text);
  assert.deepEqual(parseDailyLines('甲\r\n乙\n\n丙', today, today, []).map(item => item.title), ['甲', '乙', '丙']);
});

test('匹配有空格的完整项目名，不把项目名中的时间当成事项时间', () => {
  const { item } = parseDaily('复查材料 #研究 下午3点', today, today, [
    { projectId: 'short', name: '研究' }, { projectId: 'long', name: '研究 下午3点' },
  ]);
  assert.equal(item.projectId, 'long');
  assert.equal(item.time, null);
  assert.equal(item.title, '复查材料');
});

test('在光标位置搜索项目，前缀优先，并保留输入片段外的文字', () => {
  const projects = [{ projectId: 'p1', name: 'Alpha Chat' }, { projectId: 'p2', name: 'Chat Desktop' }];
  const prefix = '整理 ＃chat';
  const text = `${prefix}Old 会议纪要`;
  const suggestion = suggestDailyProjects(text, prefix.length, projects);
  assert.deepEqual(suggestion?.options.map(option => option.projectId), ['p2', 'p1']);
  assert.equal(text.slice(suggestion?.start, suggestion?.end), '＃chatOld');
  assert.equal(suggestDailyProjects('整理#chat', 9, projects), null);
  assert.equal(parse('跟进 ＃multivac').item.projectId, 'p');
});
