import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { COORDINATOR_AGENT_ID, DEFAULT_AGENT_ID, type ModelSettingsSnapshot, type Task } from '@multivac/contracts';
import { AgentService, AgentServiceError } from '../src/application/agent-service.js';
import { PreferencesService } from '../src/application/preferences-service.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { TaskExecutionService } from '../src/application/task-execution-service.js';
import { TaskService } from '../src/application/task-service.js';
import { TaskServiceError } from '../src/modules/tasks/task-error.js';
import { readWorkingDirectoryAgentsFile, renderTaskConventions, splitTaskConventions, TASK_AGENTS_FILE_MAX_BYTES } from '../src/application/task-agent-runtime.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

/** 一个可用模型（model-a，支持 high）与一个不可用模型（model-off）的配置快照。 */
function snapshot(): ModelSettingsSnapshot {
  const capabilities = { source: 'pi-catalog' as const, input: ['text' as const], reasoning: true, thinkingLevels: ['off', 'high'] as ('off' | 'high')[], contextWindow: 1000, maxTokens: 100 };
  return {
    revision: 1, defaultProfileId: 'model-a',
    profiles: [
      { profileId: 'model-a', displayName: '模型 A', provider: 'p', modelId: 'a', protocol: 'openai-completions', endpoint: null, capabilities, invalid: false },
      { profileId: 'model-off', displayName: '停用模型', provider: 'p', modelId: 'off', protocol: 'openai-completions', endpoint: null, capabilities, invalid: false },
    ],
    availability: [
      { profileId: 'model-a', authenticated: true, available: true, message: null },
      { profileId: 'model-off', authenticated: true, available: true, message: null },
    ],
  } as unknown as ModelSettingsSnapshot;
}

function services(root: string) {
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  let current = snapshot();
  // 先建任务服务，再接入智能体服务的校验与删除限制，与应用装配顺序一致。
  let agents!: AgentService;
  const preferences = new PreferencesService(store.preferences, (id) => agents.requireExecutable(id));
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {}, defaultAgentId: () => preferences.defaultTaskAgentId(), requireAgent: (id) => {
    try { return agents.requireExecutable(id); }
    catch (error) {
      if (error instanceof AgentServiceError) throw new TaskServiceError(error.code, error.message);
      throw error;
    }
  } });
  agents = new AgentService({
    repository: store.agents, preferences, modelSettings: { getSnapshot: async () => current },
    usage: (id) => tasks.list({ agentId: id, viewStatus: 'unfinished', limit: 1 }).total ? '仍有未完成的任务使用这个智能体。' : null,
  });
  return { store, tasks, agents, preferences, setSnapshot: (next: ModelSettingsSnapshot) => { current = next; } };
}

test('任务绑定执行智能体：缺省通用执行、旧记录兼容、校验与按智能体筛选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-agent-'));
  const { store, tasks, agents } = services(root);
  try {
    const reviewer = (await agents.create({ commandId: 'agent', name: '代码审查', modelProfileId: 'model-a', thinkingLevel: 'high', instructions: '先列风险。' })).agent;

    const plain = tasks.create({ commandId: 'plain', title: '默认', goal: '整理' }).task;
    assert.equal(plain.agentId, DEFAULT_AGENT_ID);
    // 显式选择通用执行与缺省等价，同一命令可以重放，保持升级前创建命令的重放指纹。
    assert.deepEqual(tasks.create({ commandId: 'plain', title: '默认', goal: '整理', agentId: DEFAULT_AGENT_ID }).task, plain);
    const bound = tasks.create({ commandId: 'bound', title: '审查', goal: '审查改动', agentId: reviewer.agentId }).task;
    assert.equal(bound.agentId, reviewer.agentId);
    assert.throws(() => tasks.create({ commandId: 'bound', title: '审查', goal: '审查改动' }), /同一个命令 ID/);

    assert.throws(() => tasks.create({ commandId: 'coord', title: '协调', goal: '协调', agentId: COORDINATOR_AGENT_ID }), /固定配置/);
    assert.throws(() => tasks.create({ commandId: 'missing', title: '缺失', goal: '缺失', agentId: 'missing-agent' }), /不存在/);
    assert.throws(() => tasks.preview({ title: '预览', goal: '预览', agentId: COORDINATOR_AGENT_ID }), /固定配置/);

    // 升级前的任务记录没有 agentId，按通用执行计入筛选。
    const legacy: Task = { ...plain, taskId: 'legacy-task', title: '旧任务' };
    delete legacy.agentId;
    store.tasks.save(legacy, null);
    const generalIds = tasks.list({ agentId: DEFAULT_AGENT_ID, limit: 10 }).tasks.map((task) => task.taskId).sort();
    assert.deepEqual(generalIds, ['legacy-task', plain.taskId].sort());
    assert.deepEqual(tasks.list({ agentId: reviewer.agentId, limit: 10 }).tasks.map((task) => task.taskId), [bound.taskId]);

    // 首次执行前可以更换智能体；更换为固定配置被拒绝。
    const switched = tasks.update(plain.taskId, { commandId: 'switch', revision: plain.revision, patch: { agentId: reviewer.agentId } }).task;
    assert.equal(switched.agentId, reviewer.agentId);
    assert.throws(() => tasks.update(plain.taskId, { commandId: 'switch-coord', revision: switched.revision, patch: { agentId: COORDINATOR_AGENT_ID } }), /固定配置/);

    // 未结束的任务仍引用时不能删除智能体。
    assert.throws(() => agents.remove(reviewer.agentId, { commandId: 'delete', revision: reviewer.revision }), /未完成的任务/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('新建与预览使用任务智能体偏好，显式选择优先，重放与子任务不随偏好变化', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-agent-default-'));
  const { store, tasks, agents, preferences } = services(root);
  try {
    const preferred = (await agents.create({ commandId: 'agent-preferred', name: '偏好智能体' })).agent.agentId;
    const other = (await agents.create({ commandId: 'agent-other', name: '另一个智能体' })).agent.agentId;
    const draft = { title: '新任务', goal: '整理' };
    const command = { ...draft, commandId: 'default' };
    assert.equal(tasks.preview(draft).agentId, DEFAULT_AGENT_ID);
    preferences.update({ defaultTaskAgentId: preferred });
    assert.equal(tasks.preview(draft).agentId, preferred);
    const created = tasks.create(command).task;
    assert.equal(created.agentId, preferred);
    assert.throws(() => tasks.create({ ...command, agentId: DEFAULT_AGENT_ID }), /同一个命令 ID/);
    for (const agentId of [DEFAULT_AGENT_ID, other]) {
      assert.equal(tasks.preview({ ...draft, agentId }).agentId, agentId);
      assert.equal(tasks.create({ ...draft, agentId, commandId: `explicit:${agentId}` }).task.agentId, agentId);
    }
    preferences.update({ defaultTaskAgentId: other });
    assert.deepEqual(tasks.create(command).task, created);
    assert.equal(tasks.get(created.taskId).agentId, preferred);
    const child = { ...draft, parentTaskId: created.taskId };
    assert.equal(tasks.preview(child).agentId, preferred);
    assert.equal(tasks.create({ ...child, commandId: 'child' }).task.agentId, preferred);
    assert.equal(tasks.create({ ...child, commandId: 'child-explicit', agentId: other }).task.agentId, other);
    const legacy = { ...created, taskId: 'legacy-parent' };
    delete legacy.agentId;
    store.tasks.save(legacy, null);
    assert.equal(tasks.create({ ...child, parentTaskId: legacy.taskId, commandId: 'legacy-child' }).task.agentId, DEFAULT_AGENT_ID);
    preferences.update({ defaultTaskAgentId: null });
    assert.equal(tasks.create({ ...draft, commandId: 'cleared' }).task.agentId, DEFAULT_AGENT_ID);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('父任务的智能体已删除时，子任务预览和新建回退到偏好或通用执行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-agent-deleted-parent-'));
  const { store, tasks, agents, preferences } = services(root);
  try {
    const retired = (await agents.create({ commandId: 'retired', name: '旧执行智能体' })).agent;
    const preferred = (await agents.create({ commandId: 'preferred', name: '当前偏好智能体' })).agent;
    const parent = tasks.create({ commandId: 'parent', title: '父任务', goal: '整理', humanOnly: true, agentId: retired.agentId }).task;
    tasks.confirmHumanCompletion(parent.taskId, { commandId: 'complete', revision: parent.revision });
    agents.remove(retired.agentId, { commandId: 'delete-retired', revision: retired.revision });
    assert.equal(tasks.get(parent.taskId).agentId, retired.agentId);

    const draft = { title: '子任务', goal: '复核', parentTaskId: parent.taskId };
    for (const defaultTaskAgentId of [preferred.agentId, null]) {
      preferences.update({ defaultTaskAgentId });
      const expectedAgentId = defaultTaskAgentId ?? DEFAULT_AGENT_ID;
      assert.equal(tasks.preview(draft).agentId, expectedAgentId);
      assert.equal(tasks.create({ ...draft, commandId: `child:${expectedAgentId}` }).task.agentId, expectedAgentId);
    }
    assert.throws(() => tasks.preview({ ...draft, agentId: retired.agentId }), /不存在或已删除/);
    assert.throws(() => tasks.create({ ...draft, agentId: retired.agentId, commandId: 'child-explicit-deleted' }), /不存在或已删除/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('默认执行智能体偏好持久化并校验引用；删除时清除偏好并通知订阅者', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-agent-preference-'));
  const { store, agents, preferences, tasks } = services(root);
  try {
    const preferred = (await agents.create({ commandId: 'preferred', name: '偏好智能体' })).agent;
    assert.equal(preferences.get().defaultTaskAgentId, null);
    assert.equal(preferences.update({ defaultTaskAgentId: DEFAULT_AGENT_ID }).defaultTaskAgentId, null);
    assert.equal(preferences.update({ defaultTaskAgentId: preferred.agentId }).defaultTaskAgentId, preferred.agentId);
    assert.equal(new PreferencesService(store.preferences, id => agents.requireExecutable(id)).get().defaultTaskAgentId, preferred.agentId);
    assert.throws(() => preferences.update({ defaultTaskAgentId: COORDINATOR_AGENT_ID }), /不能用于执行任务/);
    assert.throws(() => preferences.update({ defaultTaskAgentId: 'missing-agent' }), /不存在/);
    assert.equal(preferences.get().defaultTaskAgentId, preferred.agentId);
    for (const invalid of ['missing-agent', COORDINATOR_AGENT_ID]) {
      store.preferences.set('defaultTaskAgentId', invalid);
      assert.equal(preferences.get().defaultTaskAgentId, null);
    }
    preferences.update({ defaultTaskAgentId: preferred.agentId });
    const changes: (string | null | undefined)[] = [];
    preferences.onChanged(current => {
      assert.throws(() => agents.get(preferred.agentId), /不存在/);
      changes.push(current.defaultTaskAgentId);
    });
    const deletion = { commandId: 'delete-preferred', revision: preferred.revision };
    const db = new DatabaseSync(join(root, 'db.sqlite'));
    try {
      db.exec(`CREATE TRIGGER reject_delete_receipt BEFORE INSERT ON agent_command BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
      assert.throws(() => agents.remove(preferred.agentId, deletion), /injected/);
      assert.equal(agents.get(preferred.agentId).agentId, preferred.agentId);
      assert.equal(preferences.get().defaultTaskAgentId, preferred.agentId);
      assert.deepEqual(changes, []);
      db.exec('DROP TRIGGER reject_delete_receipt');
    } finally { db.close(); }
    assert.deepEqual(agents.remove(preferred.agentId, deletion), agents.remove(preferred.agentId, deletion));
    assert.deepEqual(changes, [null]);
    assert.equal(store.preferences.get('defaultTaskAgentId'), null);
    assert.equal(tasks.preview({ title: '预览', goal: '删除后回退' }).agentId, DEFAULT_AGENT_ID);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('启动前核对智能体模型，运行记录保存选定的智能体，已执行的任务不能更换智能体', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-agent-exec-'));
  const { store, tasks, agents, preferences, setSnapshot } = services(root);
  const execution = new TaskExecutionService({ settleArtifacts: async () => {},
    tasks, runs: store.taskRuns, events: new AssistantEventStream(),
    prepare: async () => { throw new Error('测试不准备目录'); },
    createSession: async () => {}, runtime: () => { throw new Error('尚无会话'); },
    admitAgent: async (id) => { await agents.admit(id); },
  });
  try {
    const offline = (await agents.create({ commandId: 'agent', name: '离线模型', modelProfileId: 'model-off' })).agent;

    // 模型在保存后变为不可用：启动被拒绝，任务保持未执行，没有运行记录。
    const broken = snapshot();
    broken.availability[1] = { ...broken.availability[1]!, available: false, message: '认证已失效。' };
    setSnapshot(broken);
    preferences.update({ defaultTaskAgentId: offline.agentId });
    const task = tasks.create({ commandId: 'task', title: '执行', goal: '整理' }).task;
    assert.equal(task.agentId, offline.agentId);
    await assert.rejects(execution.control(task.taskId, { commandId: 'start-blocked', revision: task.revision, action: 'start' }), /模型待核对：认证已失效/);
    assert.equal(tasks.get(task.taskId).status, 'idle');
    assert.equal(store.taskRuns.list(task.taskId).length, 0);

    setSnapshot(snapshot());
    await execution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });
    const run = store.taskRuns.list(task.taskId)[0]!;
    assert.equal(run.agentId, offline.agentId);
    // 已受理的启动命令重放时不再核对模型，按原结果返回。
    setSnapshot(broken);
    await execution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });

    const latest = tasks.get(task.taskId);
    assert.throws(() => tasks.update(task.taskId, { commandId: 'switch', revision: latest.revision, patch: { agentId: DEFAULT_AGENT_ID } }), /不能更换执行智能体/);
  } finally {
    execution.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('执行约定按项目默认约束、AGENTS.md、智能体指令的顺序并列，空的部分省略且可拆分共享与动态段', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-conventions-'));
  try {
    assert.equal(renderTaskConventions({ agentName: '通用执行', instructions: '  ', projectConstraints: '', agentsFile: null }), '');
    assert.deepEqual(splitTaskConventions({ agentName: '通用执行', instructions: '  ', projectConstraints: '', agentsFile: null }), { shared: '', dynamic: '' });

    await writeFile(join(root, 'AGENTS.md'), '# 仓库约定\n提交前运行测试。\n');
    const conventionsInput = {
      agentName: '代码审查', instructions: '先列风险。', projectConstraints: '只改 docs 目录。',
      agentsFile: readWorkingDirectoryAgentsFile(root),
    };
    const text = renderTaskConventions(conventionsInput);
    const order = ['## 本任务的执行约定', '### 项目默认约束\n只改 docs 目录。', '### 工作目录的 AGENTS.md\n# 仓库约定\n提交前运行测试。', '### 执行智能体「代码审查」的指令\n先列风险。'];
    const positions = order.map((part) => text.indexOf(part));
    assert.ok(positions.every((position) => position >= 0), text);
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    assert.match(text, /不扩大工具、目录与授权边界/);

    const split = splitTaskConventions(conventionsInput);
    assert.match(split.shared, /### 项目默认约束/);
    assert.match(split.shared, /### 工作目录的 AGENTS\.md/);
    assert.doesNotMatch(split.shared, /执行智能体「/);
    assert.equal(split.dynamic, '### 执行智能体「代码审查」的指令\n先列风险。');

    const onlyAgent = splitTaskConventions({ agentName: '代码审查', instructions: '先列风险。', projectConstraints: '', agentsFile: null });
    assert.equal(onlyAgent.shared, '');
    assert.match(onlyAgent.dynamic, /## 本任务的执行约定/);
    assert.match(onlyAgent.dynamic, /不扩大工具、目录与授权边界/);
    assert.match(onlyAgent.dynamic, /### 执行智能体「代码审查」的指令\n先列风险。/);

    const onlyProject = renderTaskConventions({ agentName: '通用执行', instructions: '', projectConstraints: '只读。', agentsFile: null });
    assert.doesNotMatch(onlyProject, /执行智能体|AGENTS\.md/);

    // 超长文件截断并注明；链接与目录不读取。
    const large = join(root, 'large');
    await mkdir(large);
    await writeFile(join(large, 'AGENTS.md'), '约'.repeat(TASK_AGENTS_FILE_MAX_BYTES));
    const truncated = readWorkingDirectoryAgentsFile(large)!;
    assert.equal(truncated.truncated, true);
    assert.ok(Buffer.byteLength(truncated.content) <= TASK_AGENTS_FILE_MAX_BYTES);
    assert.doesNotMatch(truncated.content, /\uFFFD/);
    assert.match(renderTaskConventions({ agentName: 'x', instructions: '', projectConstraints: '', agentsFile: truncated }), /以上为开头部分/);

    const linked = join(root, 'linked');
    await mkdir(linked);
    await symlink(join(root, 'AGENTS.md'), join(linked, 'AGENTS.md'));
    assert.equal(readWorkingDirectoryAgentsFile(linked), null);
    assert.equal(readWorkingDirectoryAgentsFile(join(root, 'absent')), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
