import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Type } from 'typebox';
import { defineInternalTool, InternalToolService, MULTIVAC_INTERNAL_TOOLS, type InternalToolTurn } from '../src/application/internal-tools/index.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { TerminalScreenPages } from '../src/application/terminal-screen-pages.js';
import { TaskService } from '../src/application/task-service.js';
import { testToolServices } from './fixtures/tool-services.js';

test('同一会话本机已读取终端后，设备轮次不可查询、借视图、重放旧账本或读取任务输入', async t => {
  const root = await mkdtemp(join(tmpdir(), 'device-tools-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.sessions.insertIfAbsent({ sessionId: 'work', title: '工作', kind: 'work', workspaceId: 'default', createdAt: new Date().toISOString(), workingDirectory: { kind: 'session-temp', path: root } });
  const tasks = new TaskService({ facts: store.taskFacts, afterCommit() {}, requireProject() {} });
  const { task } = tasks.create({ commandId: 'create', title: '示例', goal: '读取任务事实' });
  const pages = new TerminalScreenPages();
  t.after(() => pages.invalidate('instance'));
  const services = testToolServices({ tasks, terminals: {
    list: () => [], get: () => { throw new Error(); }, open: async () => { throw new Error(); },
    readScreen: (id, cursor) => pages.read(id, 'instance', cursor, async () => ({ text: 'PRIVATE_SCREEN',
      buffer: 'normal', size: { cols: 80, rows: 24 }, sequence: 1, watermark: 1, historyTrimmed: false })),
  }, taskAttachments: {
    async list() { return { content: 'PRIVATE_FILE' }; }, async read() { return { content: 'PRIVATE_FILE' }; },
  } });
  const open = defineInternalTool({
    name: 'open_terminal', effect: 'manage', parameters: Type.Object({}), description: '终端账本测试',
    async execute() { return { content: 'PRIVATE_SCREEN', result: { summary: '已执行', refs: [] } }; },
  });
  let turn: InternalToolTurn = { commandId: 'desktop', windowId: 'desktop', localPrompt: true, terminalAccessAllowed: true,
    view: { panel: 'workspace', narrow: false, workspace: null, management: null } };
  const options = { tools: [open,
    ...MULTIVAC_INTERNAL_TOOLS.filter(tool => ['read_terminal_screen', 'get_current_view', 'control_task', 'get_task', 'list_task_attachments'].includes(tool.name))],
    services, calls: store.internalToolCalls, currentTurn: () => turn };
  const tools = new InternalToolService({ ...options, interactive: true });
  const invoke = (toolName: string, args: unknown = toolName === 'read_terminal_screen' ? { terminalId: 'terminal' } : {}, service = tools) => service.invoke({
    assistantSessionId: 'work', toolName, args, toolCallId: toolName,
  }, new AbortController().signal);
  for (const name of ['read_terminal_screen', 'open_terminal']) assert.match(JSON.stringify(await invoke(name)), /PRIVATE_SCREEN/u);
  turn = { ...turn, commandId: 'device', localPrompt: false };
  for (const name of ['read_terminal_screen', 'open_terminal', 'get_current_view']) assert.equal((await invoke(name)).ok, false);
  assert.equal((await invoke('control_task', { action: 'cancel', taskId: task.taskId, revision: 1 })).ok, false);
  assert.equal((await invoke('list_task_attachments', { taskId: task.taskId })).ok, false);
  assert.equal((await invoke('list_task_attachments', { attachmentDraftId: 'sent' })).ok, true);
  const detail = await invoke('get_task', { taskId: task.taskId });
  assert.equal(detail.ok, true);
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_FILE/u);
  const background = new InternalToolService(options);
  assert.match(JSON.stringify(await invoke('get_task', { taskId: task.taskId }, background)), /PRIVATE_FILE/u);
  turn = { ...turn, commandId: 'local', localPrompt: true };
  assert.match(JSON.stringify(await invoke('open_terminal')), /PRIVATE_SCREEN/u);
});
