import { Bell, Blocks, Layers, Inbox, Cpu, Folder, Archive, SlidersHorizontal, ListTodo, BookOpen, NotebookPen, Presentation, CalendarDays, ChartColumn, UserCog, type LucideIcon } from 'lucide-react';

/**
 * 管理导航的分组：工作（定期过一遍的事务）、应用（可长时间停留的应用页）、设置（改完就不用再管的配置）。
 * 顺序即导航中的显示顺序；设置组在有其他分组时沉到底部。
 */
export const MANAGEMENT_GROUPS = [
  { id: 'work', label: '工作' },
  { id: 'apps', label: '应用' },
  { id: 'settings', label: '设置' },
] as const;

export type ManagementGroupId = (typeof MANAGEMENT_GROUPS)[number]['id'];

/**
 * 管理页的宽度类型（与原型一致）：
 * - `full`：铺满可用宽度，用于列表 + 详情、统计仪表板这类需要横向空间的页面；
 * - `limited`：正文限宽（页头仍铺满），用于偏好这类“一行说明 + 一个控件”的简单规则页，避免行被拉得过长。
 */
export type ManagementPageWidth = 'full' | 'limited';

export interface ManagementPageDefinition {
  id: string;
  group: ManagementGroupId;
  /** 导航项、顶栏位置与页面标题共用的名称。 */
  label: string;
  icon: LucideIcon;
  /** 页面宽度：由页面在注册时声明，页面容器据此排版，见 ManagementPageWidth。 */
  width: ManagementPageWidth;
}

/**
 * 管理页注册表：只登记已实现的页面，未实现的页面不占位，也不显示为入口。
 * 同组页面按登记顺序排列。新增页面在这里加一项，再在 App 的页面内容表里给出对应内容。
 */
export const MANAGEMENT_PAGES = [
  { id: 'daily', group: 'work', label: '日常', icon: CalendarDays, width: 'full' },
  { id: 'tasks', group: 'work', label: '任务', icon: ListTodo, width: 'full' },
  { id: 'inbox', group: 'work', label: 'Inbox', icon: Inbox, width: 'full' },
  { id: 'skills', group: 'settings', label: '能力', icon: Blocks, width: 'full' },
  { id: 'reading', group: 'apps', label: '读书', icon: BookOpen, width: 'full' },
  { id: 'notes', group: 'apps', label: '笔记', icon: NotebookPen, width: 'full' },
  { id: 'whiteboard', group: 'apps', label: '白板', icon: Presentation, width: 'full' },
  { id: 'analysis', group: 'apps', label: '分析本', icon: Layers, width: 'full' },
  {
    id: 'archive',
    group: 'settings',
    label: '归档',
    icon: Archive,
    width: 'full',
  },
  {
    id: 'projects',
    group: 'settings',
    label: '项目',
    icon: Folder,
    width: 'full',
  },
  {
    id: 'agents',
    group: 'settings',
    label: '智能体',
    icon: UserCog,
    width: 'full',
  },
  {
    id: 'models',
    group: 'settings',
    label: '模型',
    icon: Cpu,
    width: 'full',
  },
  {
    id: 'preferences',
    group: 'settings',
    label: '偏好',
    icon: SlidersHorizontal,
    width: 'limited',
  },
  { id: 'notifications', group: 'settings', label: '通知渠道', icon: Bell, width: 'limited' },
  { id: 'usage', group: 'settings', label: '统计', icon: ChartColumn, width: 'full' },
] as const satisfies readonly ManagementPageDefinition[];

export type ManagementPageId = (typeof MANAGEMENT_PAGES)[number]['id'];
export const DEFAULT_MANAGEMENT_PAGE: ManagementPageId = 'tasks';
export type ManagementPageEntry = ManagementPageDefinition & { id: ManagementPageId };

/** 面板跳转「常用」冷启动默认页（刚好平铺一行）。 */
export const DEFAULT_FREQUENT_PAGES: readonly ManagementPageId[] = ['daily', 'tasks', 'notes', 'reading', 'inbox'];

const VISIT_STORAGE_KEY = 'multivac.management-visits';
const VISIT_WINDOW = 40;

function readVisitHistory(): ManagementPageId[] {
  try {
    const raw = window.localStorage.getItem(VISIT_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = new Set<string>(MANAGEMENT_PAGES.map((page) => page.id));
    return parsed.filter((id): id is ManagementPageId => typeof id === 'string' && valid.has(id)).slice(-VISIT_WINDOW);
  } catch {
    return [];
  }
}

/** 记录一次管理子页访问，用于面板跳转按近期频次计算常用页面。 */
export function recordManagementPageVisit(pageId: ManagementPageId): void {
  try {
    const history = [...readVisitHistory(), pageId].slice(-VISIT_WINDOW);
    window.localStorage.setItem(VISIT_STORAGE_KEY, JSON.stringify(history));
  } catch {
    // 隐私模式或存储不可用时静默降级为默认常用页。
  }
}

/** 按近期访问频次取前 N 个常用管理子页，不足时以默认常用页补齐。 */
export function frequentManagementPages(limit = 5, history: readonly ManagementPageId[] = readVisitHistory()): ManagementPageId[] {
  const counts = new Map<ManagementPageId, { count: number; last: number }>();
  history.forEach((id, index) => {
    const prev = counts.get(id);
    counts.set(id, { count: (prev?.count ?? 0) + 1, last: index });
  });
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last)
    .map(([id]) => id);
  const result: ManagementPageId[] = [];
  for (const id of [...ranked, ...DEFAULT_FREQUENT_PAGES]) {
    if (result.length >= limit) break;
    if (!result.includes(id)) result.push(id);
  }
  return result;
}

/** 管理子页的搜索关键词（供 ⌘G 面板跳转筛选使用）。 */
export const MANAGEMENT_PAGE_KEYWORDS: Record<ManagementPageId, readonly string[]> = {
  daily: ['日常', '待办', '日程', 'daily'],
  // 运行与定时安排已并入任务页，原关键词继续指向任务页。
  tasks: ['任务', '待办', '运行', '执行', '进程', '定时', '安排', '提醒', 'task', 'todo', 'runs', 'schedule'],
  inbox: ['请求', '授权', '澄清', '验收', '恢复', 'inbox'],
  reading: ['书架', '书伴', '读书', 'reading'],
  whiteboard: ['白板', '画框', '画布', 'Excalidraw', 'whiteboard'],
  notes: ['笔记', 'Markdown', '梳理助手', 'notes'],
  analysis: ['分析本', '资料', 'analysis'],
  skills: ['Skill', '技能', '能力', 'skills'],
  archive: ['归档', '恢复', '会话', 'archive'],
  projects: ['目录', '项目', 'projects'],
  agents: ['智能体', '执行配置', '指令', 'agent'],
  models: ['API Key', '模型', '协议', '推理', 'models'],
  preferences: ['最近', '偏好', '临时目录', '笔记密码', 'preferences'],
  notifications: ['通知渠道', '微信', '提醒', '投递', 'notifications'],
  usage: ['统计', '时间', '流动时间', '用量', 'token', '缓存', 'usage'],
};

export interface ManagementNavGroup<P extends ManagementPageDefinition> {
  id: ManagementGroupId;
  label: string;
  pages: P[];
}

/** 按分组整理导航；没有任何已实现页面的分组不出现，也就不显示分组标题。 */
export function managementNavGroups<P extends ManagementPageDefinition>(pages: readonly P[]): ManagementNavGroup<P>[] {
  return MANAGEMENT_GROUPS
    .map((group) => ({ id: group.id, label: group.label, pages: pages.filter((page) => page.group === group.id) }))
    .filter((group) => group.pages.length > 0);
}

/** 管理导航：由注册表派生，模块加载时整理一次。 */
export const MANAGEMENT_NAV = managementNavGroups<ManagementPageEntry>(MANAGEMENT_PAGES);

/**
 * 面板跳转里“管理”的一句说明：列出工作组的页面，设置组合称“设置”，如“会话与设置”。
 * 由注册表派生，新增工作页后随之更新；应用组是停留的地方，不列入（与原型一致）。
 */
export function managementSummary(groups: readonly ManagementNavGroup<ManagementPageDefinition>[]): string {
  const parts = groups.flatMap((group) => {
    if (group.id === 'work') return group.pages.map((page) => page.label);
    return group.id === 'settings' ? [group.label] : [];
  });
  return parts.length > 1 ? `${parts.slice(0, -1).join('、')}与${parts.at(-1)}` : parts.join('');
}

export function managementPage(id: ManagementPageId): ManagementPageEntry {
  // 注册表是 as const 常量，按 id 必然能找到。
  return MANAGEMENT_PAGES.find((page) => page.id === id)!;
}

/** 上次页面/历史入口来自旧版本时迁移到现有页面（运行与定时安排并入任务页）；未知值使用当前默认页。 */
export function resolveManagementPage(id: unknown): ManagementPageId {
  if (id === 'sessions') return 'archive';
  if (id === 'runs' || id === 'schedules') return 'tasks';
  if (id === 'conversations') return 'reading';
  return MANAGEMENT_PAGES.find((page) => page.id === id)?.id ?? DEFAULT_MANAGEMENT_PAGE;
}
