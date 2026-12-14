import { Type } from 'typebox';

/**
 * 管理中已实现的页面：发送时的当前视图、Multivac 打开管理页的工具与导航指令共用这一份。
 * 与界面的管理页注册表（web 的 MANAGEMENT_PAGES）一致；新增管理页时两处都要加。
 * 这里只依赖 typebox，其他契约模块都可以引用而不形成循环依赖。
 */

/** 管理中已实现的页面（与界面的管理页注册表一致）。 */
export const MANAGEMENT_PAGE_IDS = ['tasks', 'schedules', 'runs', 'inbox', 'reading', 'notes', 'whiteboard', 'analysis', 'daily', 'archive', 'projects', 'agents', 'models', 'preferences', 'usage', 'skills', 'notifications'] as const;
export const ManagementPageIdSchema = Type.Union([
  Type.Literal('archive'), Type.Literal('projects'), Type.Literal('agents'), Type.Literal('models'), Type.Literal('preferences'),
  Type.Literal('schedules'), Type.Literal('tasks'), Type.Literal('inbox'), Type.Literal('runs'), Type.Literal('reading'), Type.Literal('notes'), Type.Literal('whiteboard'), Type.Literal('analysis'), Type.Literal('daily'), Type.Literal('usage'),
  Type.Literal('skills'), Type.Literal('notifications'),
]);
export type ManagementPageIdValue = (typeof MANAGEMENT_PAGE_IDS)[number];

/** 管理页在对话与说明里的称呼。 */
export const MANAGEMENT_PAGE_LABELS: Readonly<Record<ManagementPageIdValue, string>> = {
  skills: '设置 · 能力',
  notifications: '设置 · 通知渠道',
  reading: '应用 · 读书',
  notes: '应用 · 笔记',
  whiteboard: '应用 · 白板',
  daily: '工作 · 日常',
  analysis: '应用 · 分析本',
  schedules: '工作 · 定时安排',
  tasks: '任务', inbox: 'Inbox', runs: '运行',
  archive: '设置 · 归档',
  projects: '设置 · 项目',
  agents: '设置 · 智能体',
  models: '设置 · 模型',
  preferences: '设置 · 偏好',
  usage: '设置 · 统计',
};
