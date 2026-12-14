import assert from 'node:assert/strict';
import test from 'node:test';
import { Cpu } from 'lucide-react';
import { MANAGEMENT_PAGE_IDS, ManagementPageIdSchema } from '@multivac/contracts';
import { Check } from 'typebox/value';
import {
  resolveManagementPage,
  MANAGEMENT_NAV,
  MANAGEMENT_PAGES,
  managementNavGroups,
  managementSummary,
  type ManagementPageDefinition,
} from '../src/app/management-nav.js';

function page(id: string, group: ManagementPageDefinition['group']): ManagementPageDefinition {
  return { id, group, label: id, icon: Cpu, width: 'full' };
}

test('管理导航只列已实现的工作、应用与设置页面', () => {
  // 记住的授权按归属放在项目详情、会话授权窗口与标题栏的工作目录里，没有单独的页面。
  assert.deepEqual(MANAGEMENT_PAGES.map((item) => item.id), ['daily', 'tasks', 'inbox', 'skills', 'reading', 'notes', 'whiteboard', 'analysis', 'archive', 'projects', 'agents', 'models', 'preferences', 'notifications', 'usage']);
  // 契约仍保留 runs 与 schedules 作为旧入口，前端统一落到任务页。
  assert.deepEqual([...MANAGEMENT_PAGE_IDS].filter((id) => id !== 'runs' && id !== 'schedules').sort(), MANAGEMENT_PAGES.map(item => item.id).sort());
  assert.equal(Check(ManagementPageIdSchema, 'conversations'), false);
  assert.equal(Check(ManagementPageIdSchema, 'whiteboard'), true);
  assert.equal(Check(ManagementPageIdSchema, 'notes'), true);
  assert.deepEqual(
    MANAGEMENT_NAV.map((group) => ({ id: group.id, label: group.label, pages: group.pages.map((item) => item.label) })),
    [{ id: 'work', label: '工作', pages: ['日常', '任务', 'Inbox'] }, { id: 'apps', label: '应用', pages: ['读书', '笔记', '白板', '分析本'] }, { id: 'settings', label: '设置', pages: ['能力', '归档', '项目', '智能体', '模型', '偏好', '通知渠道', '统计'] }],
  );
});

test('分组按“工作 / 应用 / 设置”排序，组内按登记顺序，没有页面的分组不出现', () => {
  const groups = managementNavGroups([
    page('models', 'settings'),
    page('tasks', 'work'),
    page('preferences', 'settings'),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.label, group.pages.map((item) => item.id)]),
    [['工作', ['tasks']], ['设置', ['models', 'preferences']]],
  );

  assert.deepEqual(managementNavGroups([]), []);
});

test('面板跳转里“管理”的说明由注册表派生：列出工作组的页面，设置组合称“设置”，应用组不列入', () => {
  assert.equal(managementSummary(MANAGEMENT_NAV), '日常、任务、Inbox与设置');
  assert.equal(managementSummary(managementNavGroups([
    page('tasks', 'work'),
    page('runs', 'work'),
    page('reviews', 'work'),
    page('reading', 'apps'),
    page('models', 'settings'),
  ])), 'tasks、runs、reviews与设置');
  assert.equal(managementSummary(managementNavGroups([page('models', 'settings')])), '设置');
  assert.equal(managementSummary(managementNavGroups([page('tasks', 'work')])), 'tasks');
});

test('页面宽度由注册表声明：列表 + 详情的页铺满，偏好这类简单规则页限宽', () => {
  assert.deepEqual(
    Object.fromEntries(MANAGEMENT_PAGES.map((item) => [item.id, item.width])),
    { skills: 'full', tasks: 'full', inbox: 'full', reading: 'full', notes: 'full', whiteboard: 'full', daily: 'full', analysis: 'full', archive: 'full', projects: 'full', agents: 'full', models: 'full', preferences: 'limited', notifications: 'limited', usage: 'full' },
  );
});

test('旧会话页状态迁移到归档，运行与定时安排落到任务页，未知页不会留下空白容器', () => {
  assert.equal(resolveManagementPage('sessions'), 'archive');
  assert.equal(resolveManagementPage('runs'), 'tasks');
  assert.equal(resolveManagementPage('schedules'), 'tasks');
  assert.equal(resolveManagementPage('conversations'), 'reading');
  assert.equal(resolveManagementPage('notes'), 'notes');
  assert.equal(resolveManagementPage('gone'), 'tasks');
  assert.equal(resolveManagementPage('models'), 'models');
});
