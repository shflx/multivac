import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkspaceSession } from '@multivac/contracts';
import { WorkspaceSessions, type WorkspaceSessionsApi } from '../src/features/workspace/workspace-sessions.js';

function session(sessionId: string, patch: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    sessionId,
    title: sessionId,
    kind: 'work',
    workspaceId: 'default',
    createdAt: '2026-09-28T08:00:00.000Z',
    archivedAt: null,
    parentSessionId: null,
    originText: null,
    workingDirectory: { kind: 'session-temp', path: `/work/sessions/${sessionId}` },
    ...patch,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** 按脚本返回的接口替身：list 每次调用取下一个结果，其余操作按参数生成服务端返回的会话。 */
function fakeApi(lists: Array<Promise<readonly WorkspaceSession[]>>) {
  let listCalls = 0;
  const api: WorkspaceSessionsApi = {
    list: () => lists[listCalls++] ?? Promise.reject(new Error('没有更多列表')),
    rename: async (sessionId, title) => session(sessionId, { title }),
    archive: async (sessionId) => session(sessionId, { archivedAt: '2026-09-28T09:00:00.000Z' }),
    restore: async (sessionId) => ({ session: session(sessionId), trashedDirectory: null }),
    moveToProject: async (sessionId, input) => ({
      session: session(sessionId, {
        workspaceId: input.projectId,
        workingDirectory: { kind: 'project-managed', path: `/work/projects/${input.projectId}` },
      }),
      files: null,
      sourceRemoved: true,
      tempRetentionDays: 30,
    }),
    setToolReview: async (sessionId, setting) => session(sessionId, { toolAutoReview: { enabled: setting.enabled, revision: setting.revision + 1 } }),
  };
  return { api, listCalls: () => listCalls };
}

test('并发读取共用一个请求；读取失败后再次读取会重新请求', async () => {
  const first = deferred<readonly WorkspaceSession[]>();
  const { api, listCalls } = fakeApi([first.promise, Promise.resolve([session('a')])]);
  const store = new WorkspaceSessions(api);
  let notified = 0;
  store.subscribe(() => { notified += 1; });

  const loads = [store.ensureLoaded(), store.ensureLoaded()];
  assert.equal(listCalls(), 1);
  assert.equal(store.snapshot(), null);
  first.reject(new Error('网络中断'));
  for (const load of loads) await assert.rejects(load, /网络中断/);
  assert.equal(store.snapshot(), null);
  assert.equal(notified, 0);

  await store.ensureLoaded();
  assert.equal(listCalls(), 2);
  assert.deepEqual(store.snapshot()?.map((item) => item.sessionId), ['a']);
  // 已读取后不再请求，快照引用保持不变。
  const snapshot = store.snapshot();
  await store.ensureLoaded();
  assert.equal(listCalls(), 2);
  assert.equal(store.snapshot(), snapshot);
});

test('改名、归档、恢复、新建与归入项目都以服务端返回的会话写回同一份列表，位置不变', async () => {
  const { api } = fakeApi([Promise.resolve([session('a'), session('b')])]);
  const store = new WorkspaceSessions(api);
  await store.ensureLoaded();
  const ids = () => store.snapshot()?.map((item) => `${item.sessionId}:${item.title}:${item.archivedAt ? '归档' : '进行中'}`);

  assert.equal((await store.rename('a', '改过的名')).title, '改过的名');
  assert.deepEqual(ids(), ['a:改过的名:进行中', 'b:b:进行中']);

  await store.archive('a');
  assert.deepEqual(ids(), ['a:a:归档', 'b:b:进行中']);

  assert.equal((await store.restore('a')).trashedDirectory, null);
  assert.deepEqual(ids(), ['a:a:进行中', 'b:b:进行中']);

  // 新建（或栈式深入）的会话追加在末尾，与服务端按创建时间升序一致。
  store.upsert(session('c'));
  assert.deepEqual(ids(), ['a:a:进行中', 'b:b:进行中', 'c:c:进行中']);

  // 归入项目：返回结果中的会话写回原位，工作区与工作目录随之更新。
  const moved = await store.moveToProject('b', { projectId: 'p-1', moveFiles: false });
  assert.equal(moved.sourceRemoved, true);
  assert.deepEqual(
    store.snapshot()?.map((item) => [item.sessionId, item.workspaceId, item.workingDirectory.kind]),
    [['a', 'default', 'session-temp'], ['b', 'p-1', 'project-managed'], ['c', 'default', 'session-temp']],
  );
});

test('读取期间写回的会话不会被较早的读取结果覆盖', async () => {
  const listed = deferred<readonly WorkspaceSession[]>();
  const { api } = fakeApi([listed.promise]);
  const store = new WorkspaceSessions(api);

  const load = store.ensureLoaded();
  await store.archive('a');
  store.upsert(session('new'));
  // 列表请求在归档与新建之前就已由服务端处理完。
  listed.resolve([session('a'), session('b')]);
  await load;

  assert.deepEqual(
    store.snapshot()?.map((item) => [item.sessionId, item.archivedAt !== null]),
    [['a', true], ['b', false], ['new', false]],
  );
});

test('整体重读（事件流重连后）：从未读取时不读；首次读取中时等它完成再读；重读期间推送来的会话不被覆盖；较早的重读不覆盖较新的', async () => {
  const first = deferred<readonly WorkspaceSession[]>();
  const second = deferred<readonly WorkspaceSession[]>();
  const third = deferred<readonly WorkspaceSession[]>();
  const fourth = deferred<readonly WorkspaceSession[]>();
  const { api, listCalls } = fakeApi([first.promise, second.promise, third.promise, fourth.promise]);
  const store = new WorkspaceSessions(api);

  // 尚未读取过：不发请求，之后的首次读取自然是最新的。
  await store.refresh();
  assert.equal(listCalls(), 0);

  const load = store.ensureLoaded();
  const refresh = store.refresh();
  assert.equal(listCalls(), 1);
  first.resolve([session('a')]);
  await load;
  // 首次读取完成后再读一次；期间别处的改名推送到这里。
  while (listCalls() < 2) await new Promise((resolve) => setTimeout(resolve, 0));
  store.upsert(session('a', { title: '别处改的名' }));
  second.resolve([session('a'), session('b')]);
  await refresh;
  assert.deepEqual(store.snapshot()?.map((item) => `${item.sessionId}:${item.title}`), ['a:别处改的名', 'b:b']);

  // 两次重读交错：较早发起的晚返回，不覆盖较新的结果。
  const older = store.refresh();
  const newer = store.refresh();
  while (listCalls() < 4) await new Promise((resolve) => setTimeout(resolve, 0));
  fourth.resolve([session('a'), session('b'), session('c')]);
  await newer;
  third.resolve([session('a')]);
  await older;
  assert.deepEqual(store.snapshot()?.map((item) => item.sessionId), ['a', 'b', 'c']);
});

test('工具自动审核：保存后写回新设置，较慢到达的旧快照不覆盖较新的设置版本，冲突时重读', async () => {
  const { api, listCalls } = fakeApi([
    Promise.resolve([session('a', { toolAutoReview: { enabled: false, revision: 0 } })]),
    Promise.resolve([session('a', { title: '别处改名', toolAutoReview: { enabled: false, revision: 4 } })]),
  ]);
  const store = new WorkspaceSessions(api);
  await store.ensureLoaded();

  const saved = await store.setToolReview('a', { revision: 0, enabled: true });
  assert.deepEqual(saved.toolAutoReview, { enabled: true, revision: 1 });
  assert.deepEqual(store.snapshot()?.[0]?.toolAutoReview, { enabled: true, revision: 1 });

  // 保存前发出的改名事件晚到：采用新标题，审核设置保留较新的版本。
  store.upsert(session('a', { title: '新名称', toolAutoReview: { enabled: false, revision: 0 } }));
  assert.equal(store.snapshot()?.[0]?.title, '新名称');
  assert.deepEqual(store.snapshot()?.[0]?.toolAutoReview, { enabled: true, revision: 1 });

  api.setToolReview = async () => { throw new Error('会话审核设置已更新，请重新读取。'); };
  await assert.rejects(store.setToolReview('a', { revision: 1, enabled: false }), /重新读取/);
  assert.equal(listCalls(), 2);
  assert.deepEqual(store.snapshot()?.[0]?.toolAutoReview, { enabled: false, revision: 4 });
});

test('服务端快照不含 navigationRun 时清除旧的处理中状态', async () => {
  const current = session('a', { navigationRun: { processing: true, cursor: 18 } });
  const { api } = fakeApi([Promise.resolve([current])]);
  const store = new WorkspaceSessions(api);
  await store.ensureLoaded();
  store.upsert(session('a'));
  assert.deepEqual(store.snapshot(), [session('a')]);
});

test('迟到的改名响应不会把已结束的轮次改回处理中', async () => {
  const ended = { processing: false, cursor: 23 };
  const { api } = fakeApi([Promise.resolve([session('a', { navigationRun: ended })])]);
  const store = new WorkspaceSessions(api);
  await store.ensureLoaded();
  store.upsert(session('a', { title: '新名称', navigationRun: { processing: true, cursor: 18 } }));
  assert.deepEqual(store.snapshot()?.[0], session('a', { title: '新名称', navigationRun: ended }));
});
