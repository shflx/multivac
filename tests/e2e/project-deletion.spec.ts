import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Project, ProjectDeletionPreview } from '@multivac/contracts';
import { ensureWorkspaceRail, fakeApiRoot, openArchivePage, openPanel, resetE2eState, workspaceRail } from './test-state.js';

/** 删除与恢复项目：确认、阻塞、状态变化、未知结果、多窗口同步与历史查看，全部经真实服务端执行。 */

const shots = join(import.meta.dirname, '../../.local/runs/project-deletion');
const projectsPage = (page: Page) => page.getByRole('main', { name: '项目' });
const projectList = (page: Page) => projectsPage(page).getByRole('list', { name: '项目列表' });
const deletedList = (page: Page) => projectsPage(page).getByRole('list', { name: '已删除项目列表' });
const deleteCard = (page: Page, name: string) => page.getByRole('dialog', { name: `删除项目「${name}」` });
const blockedCard = (page: Page, name: string) => page.getByRole('dialog', { name: `暂时不能删除「${name}」` });
const restoreCard = (page: Page, name: string) => page.getByRole('dialog', { name: `恢复项目「${name}」` });
const deletedEntry = (page: Page) => projectsPage(page).getByRole('button', { name: /^已删除项目/u });
const notice = (page: Page) => projectsPage(page).locator('.project-lifecycle-notice');
const screenshot = (page: Page, name: string) => page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' });
const temporary: string[] = [];

async function post<T>(request: APIRequestContext, path: string, data: object): Promise<T> {
  // 删除与恢复只接受带本机来源的写请求。
  const response = await request.post(`${fakeApiRoot}/api/${path}`, { data, headers: { origin: fakeApiRoot } });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

const createProject = async (request: APIRequestContext, name: string, directory?: string) =>
  (await post<{ project: Project }>(request, 'projects', { name, ...(directory ? { directory } : {}) })).project;

async function createSession(request: APIRequestContext, workspaceId: string, title: string): Promise<string> {
  const sessionId = `deletion-${crypto.randomUUID()}`;
  await post(request, 'sessions', { sessionId, title, workspaceId });
  return sessionId;
}

async function createTask(request: APIRequestContext, projectId: string, title: string): Promise<string> {
  const { task } = await post<{ task: { taskId: string } }>(request, 'tasks', { commandId: crypto.randomUUID(), title, goal: title, projectId });
  return task.taskId;
}

async function deleteByApi(request: APIRequestContext, project: Project): Promise<void> {
  const response = await request.get(`${fakeApiRoot}/api/projects/${project.projectId}/delete-preview`);
  const { fingerprint } = await response.json() as ProjectDeletionPreview;
  await post(request, `projects/${project.projectId}/delete`, { commandId: crypto.randomUUID(), name: project.name, fingerprint });
}

function mountedDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'multivac-delete-'));
  temporary.push(directory);
  writeFileSync(join(directory, '保留.txt'), '原内容');
  return directory;
}

async function openProjects(page: Page): Promise<void> {
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '项目' }).click();
  await expect(projectsPage(page)).toBeVisible();
}

/** 从设置打开指定项目的删除确认。 */
async function startDeletion(page: Page, name: string): Promise<void> {
  await openProjects(page);
  await projectList(page).getByRole('button').filter({ hasText: name }).click();
  await projectsPage(page).getByRole('button', { name: '删除项目…' }).click();
}

const nameInput = (page: Page, name: string) => deleteCard(page, name).getByLabel(`输入项目名「${name}」以确认`);
const confirmDelete = (page: Page, name: string) => deleteCard(page, name).getByRole('button', { name: '删除项目', exact: true });

test.beforeEach(async ({ page, request }) => {
  await resetE2eState(request);
  mkdirSync(shots, { recursive: true });
  await page.goto('/');
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
});

test.afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test('输入完整名称后删除：说明影响与保留目录，磁盘文件不动，列表选中其他项目', async ({ page, request }) => {
  const directory = mountedDirectory();
  const project = await createProject(request, '研究资料', directory);
  await createProject(request, '另一个项目');
  await createSession(request, project.projectId, '资料整理');
  await createTask(request, project.projectId, '整理目录');

  await startDeletion(page, '研究资料');
  const card = deleteCard(page, '研究资料');
  await expect(card.getByRole('button', { name: '取消' })).toBeFocused();
  await expect(card).toContainText('归档 1 个会话');
  await expect(card).toContainText('取消 1 个未完成任务');
  await expect(card).not.toContainText('条本项目内记住的文件授权');
  await expect(card).not.toContainText('个关联的定时安排');
  await screenshot(page, 'confirm');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeInViewport({ ratio: 1 });
  await screenshot(page, 'confirm-narrow');
  await page.setViewportSize({ width: 1440, height: 900 });

  await nameInput(page, '研究资料').fill('研究');
  await expect(confirmDelete(page, '研究资料')).toBeDisabled();
  await nameInput(page, '研究资料').press('Enter');
  await expect(card).toBeVisible();
  await nameInput(page, '研究资料').fill('研究资料');
  await confirmDelete(page, '研究资料').click();

  await expect(card).toHaveCount(0);
  await expect(notice(page)).toContainText('已删除项目「研究资料」。挂载目录仍在原处，未作改动。');
  await expect(notice(page)).toBeFocused();
  await expect(projectList(page).getByRole('button')).toHaveCount(1);
  await expect(projectsPage(page).getByRole('heading', { name: '另一个项目' })).toBeVisible();
  expect(existsSync(join(directory, '保留.txt'))).toBe(true);

  // 托管项目给出保留路径；删完最后一个项目后空状态仍能进入已删除项目。
  const managed = (await (await request.get(`${fakeApiRoot}/api/projects`)).json() as { projects: Project[] }).projects[0]!.directories[0]!.path;
  await startDeletion(page, '另一个项目');
  await page.setViewportSize({ width: 390, height: 844 });
  await nameInput(page, '另一个项目').fill('另一个项目');
  await confirmDelete(page, '另一个项目').click();
  await expect(page.locator('.desktop-only .project-lifecycle-notice')).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(notice(page).getByRole('list', { name: '保留的目录' })).toContainText(managed);
  await expect(notice(page).getByRole('button', { name: `复制路径 ${managed}` })).toBeVisible();
  await screenshot(page, 'deleted-notice');
  expect(existsSync(managed)).toBe(true);
  await expect(projectsPage(page).getByRole('heading', { name: '还没有项目' })).toBeVisible();
  await deletedEntry(page).click();
  await expect(deletedList(page).getByRole('listitem')).toHaveCount(2);
  await screenshot(page, 'deleted-list');
});

test('有阻塞时列出对象与原因，不能提交；处理后重新检查才可删除', async ({ page, request }) => {
  const project = await createProject(request, '忙碌项目');
  const taskId = await createTask(request, project.projectId, '等待确认口径');
  await post(request, `tasks/${taskId}/requests`, { commandId: crypto.randomUUID(), question: '按哪种口径统计？' });

  await startDeletion(page, '忙碌项目');
  const card = blockedCard(page, '忙碌项目');
  await expect(card.getByRole('region', { name: '任务', exact: true })).toContainText('等待确认口径');
  await expect(card).toContainText('有待处理的人工请求');
  await expect(card.getByRole('textbox')).toHaveCount(0);
  await expect(card.getByRole('button', { name: '删除项目', exact: true })).toHaveCount(0);

  // 其余类型只替换预览，核对分组完整与可滚动；真实的服务端判断由服务端测试覆盖。
  const route = `**/api/projects/${project.projectId}/delete-preview`;
  await page.route(route, async (handler) => {
    const response = await handler.fetch();
    const preview = await response.json() as ProjectDeletionPreview;
    await handler.fulfill({ response, json: { ...preview, blockers: [...preview.blockers,
      { kind: 'session', id: 's', title: '正在回复的会话', reason: '回复、排队、授权或工具尚未结束。' },
      { kind: 'process', id: 'p', title: '开发服务器', reason: '后台进程尚未确认结束。' },
      { kind: 'terminal', id: 't', title: '日志终端', reason: '终端尚未确认结束。' },
      { kind: 'subagent', id: 'a', title: '资料核对', reason: '子智能体尚未结束。' },
      { kind: 'occurrence', id: 'o', title: '每日整理', reason: '本次安排尚未结束。' },
    ] } });
  });
  await card.getByRole('button', { name: '重新检查' }).click();
  await expect(card.getByRole('region')).toHaveCount(6);
  await screenshot(page, 'blocked');
  await page.unroute(route);

  await card.getByRole('region', { name: '任务', exact: true }).getByRole('button', { name: /查看/u }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText('按哪种口径统计？').first()).toBeVisible();

  // 停在阻塞卡上取消任务，重新检查后变为可确认的删除卡。
  await startDeletion(page, '忙碌项目');
  await expect(card).toBeVisible();
  const { task } = await (await request.get(`${fakeApiRoot}/api/tasks/${taskId}`)).json() as { task: { revision: number } };
  await post(request, `tasks/${taskId}/control`, { commandId: crypto.randomUUID(), revision: task.revision, action: 'cancel' });
  await card.getByRole('button', { name: '重新检查' }).click();
  await expect(nameInput(page, '忙碌项目')).toBeVisible();
});

test('确认期间状态变化：停在卡上刷新预览并清空名称，重新确认才提交', async ({ page, request }) => {
  const project = await createProject(request, '变化项目');
  await startDeletion(page, '变化项目');
  const card = deleteCard(page, '变化项目');
  await nameInput(page, '变化项目').fill('变化项目');
  await createSession(request, project.projectId, '刚刚新建');
  const commandIds: string[] = [];
  page.on('request', (sent) => {
    if (sent.url().endsWith(`/projects/${project.projectId}/delete`)) commandIds.push((sent.postDataJSON() as { commandId: string }).commandId);
  });

  await confirmDelete(page, '变化项目').click();
  await expect(card).toContainText('情况有变化，请重新核对。');
  await expect(card).toContainText('归档 1 个会话');
  await expect(nameInput(page, '变化项目')).toHaveValue('');
  await expect(confirmDelete(page, '变化项目')).toBeDisabled();
  expect(commandIds).toHaveLength(1);

  await nameInput(page, '变化项目').fill('变化项目');
  await confirmDelete(page, '变化项目').click();
  await expect(notice(page)).toContainText('已删除项目「变化项目」');
  expect(new Set(commandIds).size).toBe(2);
});

test('结果未知时不说成功或失败，重试沿用同一请求', async ({ page, request }) => {
  const project = await createProject(request, '断网项目');
  const bodies: string[] = [];
  await page.route(`**/api/projects/${project.projectId}/delete`, async (route) => {
    bodies.push(route.request().postData() ?? '');
    // 第一次由服务端执行成功，但响应在途中丢失。
    if (bodies.length === 1) { await route.fetch(); await route.abort('connectionreset'); }
    else await route.continue();
  });
  await startDeletion(page, '断网项目');
  const card = deleteCard(page, '断网项目');
  await nameInput(page, '断网项目').fill('断网项目');
  await confirmDelete(page, '断网项目').click();
  await expect(card).toContainText('没有收到服务端的结果');
  await expect(notice(page)).toHaveCount(0);
  await card.getByRole('button', { name: '重试并核对结果' }).click();
  await expect(notice(page)).toContainText('已删除项目「断网项目」');
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});

test('另一窗口正在看被删项目：回到默认工作区，恢复后重新出现', async ({ page, request, context }) => {
  const project = await createProject(request, '同步项目');
  await createSession(request, project.projectId, '同步会话');
  const other = await context.newPage();
  const errors: string[] = [];
  other.on('pageerror', (error) => errors.push(error.message));
  await other.goto('/');
  await expect(other.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(other, 'workspace');
  await ensureWorkspaceRail(other);
  const group = workspaceRail(other).locator(`.rail-group[data-workspace-id="${project.projectId}"]`);
  await group.locator('.rail-folder-open').click();
  await group.getByRole('button', { name: '同步会话' }).first().click();
  await expect(group.locator('.rail-folder')).toHaveClass(/active/u);

  // 预览请求期间焦点可能离开入口，确认卡打开时没有可返回的触发元素。
  await page.route('**/delete-preview', async route => {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await route.continue();
  });
  await startDeletion(page, '同步项目');
  await page.setViewportSize({ width: 800, height: 844 });
  await nameInput(page, '同步项目').fill('同步项目');
  await confirmDelete(page, '同步项目').click();
  await expect(notice(page)).toBeVisible();
  await expect(notice(page)).toBeFocused();
  await expect(workspaceRail(other).locator('.rail-folder.active')).toContainText('默认工作区');
  await expect(workspaceRail(other).locator('.rail-folder-open').filter({ hasText: '同步项目' })).toHaveCount(0);

  await notice(page).getByRole('button', { name: '关闭' }).click();
  await deletedEntry(page).click();
  await page.getByRole('button', { name: '恢复项目「同步项目」' }).click();
  await restoreCard(page, '同步项目').getByRole('button', { name: '恢复项目' }).click();
  await expect(notice(page)).toContainText('已恢复项目「同步项目」');
  await expect(notice(page)).toBeFocused();
  await ensureWorkspaceRail(other);
  await expect(workspaceRail(other).locator('.rail-folder-open').filter({ hasText: '同步项目' })).toHaveCount(1);
  await expect(workspaceRail(other).locator('.rail-folder.active')).toContainText('默认工作区');
  expect(errors).toEqual([]);
});

test('恢复：重名时原样说明，改名后恢复并列出不可用目录，会话仍归档', async ({ page, request }) => {
  const directory = mountedDirectory();
  const project = await createProject(request, '旧项目', directory);
  await createSession(request, project.projectId, '旧会话');
  await deleteByApi(request, project);
  const replacement = await createProject(request, '旧项目');
  rmSync(directory, { recursive: true });

  await openProjects(page);
  await deletedEntry(page).click();
  await page.getByRole('button', { name: '恢复项目「旧项目」' }).click();
  const card = restoreCard(page, '旧项目');
  await expect(card).toContainText('重新读取、编辑和写入以下目录');
  await expect(card).toContainText(directory);
  await screenshot(page, 'restore');
  await expect(card).toContainText('归档');
  await card.getByRole('button', { name: '恢复项目' }).click();
  await expect(card).toContainText('已有同名项目「旧项目」，请先给现有项目改名。');
  await card.getByRole('button', { name: '取消' }).click();

  const renamed = await request.patch(`${fakeApiRoot}/api/projects/${replacement.projectId}`, { data: { name: '新项目' } });
  expect(renamed.ok()).toBe(true);
  await page.getByRole('button', { name: '恢复项目「旧项目」' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await restoreCard(page, '旧项目').getByRole('button', { name: '恢复项目' }).click();
  await expect(page.locator('.desktop-only .project-lifecycle-notice')).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(notice(page).getByRole('list', { name: '不可用的目录' })).toContainText(directory.split('/').at(-1)!);
  await expect(projectList(page).getByRole('button').filter({ hasText: '旧项目' })).toHaveCount(1);
  const { sessions } = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all&archived=include`)).json() as { sessions: { title: string; archivedAt: string | null }[] };
  expect(sessions.find(({ title }) => title === '旧会话')?.archivedAt).not.toBeNull();
});

test('已删除项目的归档会话显示原名，可看历史但不能发送或直接恢复', async ({ page, request }) => {
  const project = await createProject(request, '历史项目');
  const sessionId = await createSession(request, project.projectId, '历史会话');
  await post(request, `sessions/${sessionId}/turns`, { commandId: crypto.randomUUID(), assistantSessionId: sessionId, text: '保留这句话', contextRefs: [] });
  await expect.poll(async () => {
    const response = await request.get(`${fakeApiRoot}/api/projects/${project.projectId}/delete-preview`);
    return (await response.json() as ProjectDeletionPreview).blockers.length;
  }).toBe(0);
  await deleteByApi(request, project);

  await openArchivePage(page);
  const archive = page.getByRole('main', { name: '归档' });
  await expect(archive).toContainText('历史项目');
  await expect(archive).toContainText('项目已删除');
  await expect(archive).not.toContainText(project.projectId);
  await expect(archive.getByRole('button', { name: /^恢复/u })).toHaveCount(0);
  await screenshot(page, 'archive');
  const view = archive.getByRole('button', { name: /查看历史/u });
  await view.click();
  const history = page.getByRole('dialog', { name: '归档会话历史' });
  await expect(history).toContainText('保留这句话');
  await expect(history.getByRole('textbox')).toHaveCount(0);
  await screenshot(page, 'history');
  await page.keyboard.press('Escape');
  await expect(history).toHaveCount(0);
  await expect(view).toBeFocused();
  await archive.getByRole('button', { name: '查看已删除项目' }).click();
  await expect(deletedList(page)).toContainText('历史项目');
});

test('键盘：默认聚焦取消，Esc 关闭后焦点回到入口', async ({ page, request }) => {
  await createProject(request, '键盘项目');
  await openProjects(page);
  await projectList(page).getByRole('button').filter({ hasText: '键盘项目' }).click();
  const entry = projectsPage(page).getByRole('button', { name: '删除项目…' });
  await entry.focus();
  await page.keyboard.press('Enter');
  await expect(deleteCard(page, '键盘项目').getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(deleteCard(page, '键盘项目')).toHaveCount(0);
  await expect(entry).toBeFocused();
});
