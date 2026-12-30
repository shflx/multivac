import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Check } from 'typebox/value';
import { DailyPageSchema, DailyUnassignedPageSchema, shiftDailyDate, type DailyDraft } from '@multivac/contracts';
import { createDailyRequestHandler } from '../src/adapters/http/daily-routes.js';
import { RemoteAccess } from '../src/adapters/http/remote-access.js';
import { markDeviceRequest, allowsDevice } from './fixtures/device-policy.js';
import { terminalUnavailable } from '../src/host/pty.js';
import { DailyService } from '../src/application/daily-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { DailyQuery } from '../src/application/daily-query.js';
import { DailyError, DailyRepository } from '../src/modules/daily/repository.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const old = '2026-03-01T12:00:00.000Z';
const today = '2026-03-11T12:00:00.000Z';
const input = { zone: 'UTC', offset: 0, limit: 100, reads: [] };
const draft: DailyDraft = { title: '整理', date: null, time: null, deadline: null, important: false, projectId: null, source: null };
const probes = { agentActivity: (instance: string) => instance === 'active' ? 'processing' as const : 'unknown' as const };

class QueryDatabase extends DatabaseSync {
  statements: string[] = [];
  override prepare(sql: string) { this.statements.push(sql); return super.prepare(sql); }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daily-query-'));
  const path = join(root, 'test.db');
  new SqliteAssistantStore(path).close();
  const db = new QueryDatabase(path);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const daily = new DailyRepository(db, () => new Date(today));
  const query = new DailyQuery(daily.work, probes);
  function session(id: string, at = old, ended = true) {
    db.prepare(`INSERT INTO assistant_session_registry(session_id,title,kind,workspace_id,created_at,working_directory_kind)
      VALUES (?,?,'work','default',?,'session-temp')`).run(id, id, at);
    db.prepare(`INSERT INTO assistant_session_binding(assistant_id,runtime_session_id,runtime_session_ref,updated_at) VALUES (?,?,?,?)`).run(id, id, id, at);
    db.prepare(`INSERT INTO assistant_command_receipt(command_id,assistant_id,kind,payload_fingerprint,dispatch_mode,phase,created_at,updated_at)
      VALUES (?,?,'send','hash','prompt',?,?,?)`).run(id, id, ended ? 'terminal' : 'running', at, at);
    db.prepare('INSERT INTO assistant_prompt_anchor VALUES (?,NULL,?)').run(id, id);
    const event = db.prepare(`INSERT INTO assistant_event_projection(source_key,assistant_id,command_id,event_type,payload_json,occurred_at)
      VALUES (?,?,?,?,'{}',?)`);
    event.run(id, id, id, 'assistant.command.handed_to_pi', at);
    if (ended) event.run(`${id}-end`, id, id, 'assistant.run.succeeded', at);
  }
  function task(id: string, at = old, parent: string | null = null, projectId: string | null = null) {
    db.prepare(`INSERT INTO task VALUES (?,?,NULL,?,'idle',1,?,?)`)
      .run(id, projectId, parent, at, JSON.stringify({ title: id, updatedAt: at, projectId }));
  }
  function terminal(id: string, kind: string, instanceId = id) {
    db.prepare(`INSERT INTO workspace_terminal VALUES (?,'default',?)`).run(id, JSON.stringify({ instanceId, preset: { kind },
      status: 'running', lastActivityAt: today, directory: '/private/secret', title: kind }));
  }
  return { db, daily, query, session, task, terminal };
}

test('七天窗口按完成所在地日历跨夏令时，早期续载固定排他上界', t => {
  const { db } = fixture(t);
  let now = old;
  const daily = new DailyRepository(db, () => new Date(now));
  const zone = 'America/Los_Angeles';
  const since = shiftDailyDate('2026-03-11', -6);
  for (now of [old, '2026-03-05T07:59:59.999Z', '2026-03-05T08:00:00.000Z', '2026-03-11T06:59:59.999Z', today]) {
    const item = daily.command({ kind: 'create', commandId: now, items: [draft] }).items[0]!;
    daily.command({ kind: 'complete', commandId: `done-${now}`, id: item.id, revision: 1, completed: true, confirmRunning: true });
  }
  const recent = daily.list('done', zone, 0, 1, since);
  assert.deepEqual([recent.total, recent.nextOffset, recent.hasEarlier], [3, 1, true]);
  assert.equal(daily.list('done', 'UTC', 0, 10, since).total, 4);
  assert.equal(daily.list('done-today', zone, 0, 10).total, 1);
  assert.equal(daily.list('done-today', 'UTC', 0, 10).total, 2);
  const earlier = daily.list('done', zone, 0, 1, undefined, since);
  assert.deepEqual([earlier.total, earlier.items[0]?.completedAt], [2, '2026-03-05T07:59:59.999Z']);
  assert.equal(daily.list('done', zone, 1, 1, undefined, since).items[0]?.completedAt, old);
  const empty = daily.list('done', zone, 0, 10, '2026-04-01');
  assert.deepEqual([empty.total, empty.hasEarlier], [0, true]);
  assert.throws(() => daily.list('done', zone, 0, 10, since, since), DailyError);
  assert.throws(() => daily.list('today', zone, 0, 10, since), DailyError);
});

test('未归入在完整集合按阅读水位和宿主关系过滤后计数分页，单对象复核一致', t => {
  const { db, session, task, query, daily } = fixture(t);
  const reads = Array.from({ length: 105 }, (_, i) => {
    const sessionId = `old-${i}`;
    session(sessionId);
    return { sessionId, cursor: 1000 };
  });
  for (const id of ['history', 'sub', 'scheduled', 'book', 'note', 'archived', 'ignored', 'linked', 'no-anchor', 'unread']) session(id);
  session('running', old, false);
  session('seen-today', today);
  reads.push({ sessionId: 'seen-today', cursor: 1000 });
  task('parent'); task('child', today, 'parent'); task('deleted', today);
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  daily.command({ kind: 'complete', id: item.id, commandId: 'done', revision: 1, completed: true, confirmRunning: true });
  db.prepare(`INSERT INTO app_daily_link VALUES ('session','linked',?,'created',?)`).run(item.id, old);
  db.exec(`INSERT INTO task_run VALUES ('past','parent','history',1,'{}');
    UPDATE task SET record_json=json_set(record_json,'$.deletedAt','2026-03-11') WHERE task_id='deleted';
    INSERT INTO subagent_run VALUES ('sub','sub','p','tool',1,'2026-03-01','{}');
    INSERT INTO schedule_occurrence VALUES ('o','s','2026-03-01','agent','done','{"sessionId":"scheduled"}');
    INSERT INTO reading_discussion VALUES ('book','b','{}');
    INSERT INTO app_note VALUES ('n','{}'); INSERT INTO app_note_discussion VALUES ('note','n','{}');
    UPDATE assistant_session_registry SET archived_at='2026-03-01' WHERE session_id='archived';
    INSERT INTO app_daily_ignore VALUES ('session','ignored','2026-03-01');
    DELETE FROM assistant_prompt_anchor WHERE command_id='no-anchor';`);
  db.statements.length = 0;
  const first = query.unassigned({ ...input, reads, limit: 1 });
  assert.equal(db.statements.length, 4);
  assert.ok(Check(DailyUnassignedPageSchema, first));
  assert.deepEqual([first.total, first.nextOffset, first.items[0]?.title, first.targets], [3, 1, 'unread', []]);
  assert.deepEqual(query.unassigned({ ...input, offset: 1, reads }).items.map(row => row.title), ['running', 'seen-today']);
  const ref = { type: 'session', sessionId: 'unread' } as const;
  assert.equal(query.isUnassigned(ref, 'UTC'), true);
  assert.equal(query.isUnassigned(ref, 'UTC', 1000), false);
  assert.equal(query.isUnassigned({ ...ref, sessionId: 'linked' }, 'UTC'), false);
  db.exec('DROP TABLE workspace_terminal');
  assert.throws(() => query.unassigned(input), error => error instanceof DailyError && error.status === 503);
});

test('已结束的终端不进未归入，已有关联仍显示已结束且不算等你；命名的终端显示名称', t => {
  const { daily, db, query, terminal } = fixture(t);
  for (const id of ['ended', 'linked', 'open']) terminal(id, 'codex');
  db.exec(`UPDATE workspace_terminal SET record_json=json_set(record_json,'$.unread',json('true'),'$.title','修登录');
    UPDATE workspace_terminal SET record_json=json_set(record_json,'$.status','exited') WHERE terminal_id<>'open'`);
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  db.prepare(`INSERT INTO app_daily_link VALUES ('terminal','linked',?,'claimed',?)`).run(item.id, old);
  assert.deepEqual(query.unassigned(input).items.map(row => [row.title, row.label]), [['修登录', '等你查看']]);
  assert.equal(query.isUnassigned({ type: 'terminal', terminalId: 'ended' }, 'UTC'), false);
  assert.deepEqual(query.desktop([item]).links[item.id]!.map(row => [row.label, row.attention]), [['已结束', null]]);
});

test('归入菜单按关联工作的最近活动排序，没有关联时按记下时间', t => {
  const { daily, db, query, session } = fixture(t);
  const items = daily.command({ kind: 'create', commandId: 'add', items: ['旧', '新记', '在推进'].map(title => ({ ...draft, title })) }).items;
  const created = db.prepare(`UPDATE app_daily_item SET data=json_set(data,'$.createdAt',?) WHERE id=?`);
  [old, '2026-03-05T00:00:00.000Z', old].forEach((at, index) => created.run(at, items[index]!.id));
  session('active', today);
  db.prepare(`INSERT INTO app_daily_link VALUES ('session','active',?,'claimed',?)`).run(items[2]!.id, old);
  assert.deepEqual(query.unassigned(input).targets.map(row => row.title), ['在推进', '新记', '旧']);
});

test('按当前实例读取 AI 终端，关联批量合并、选取最新任务事件和新结果；未知不等于停止', t => {
  const { daily, db, query, terminal, session, task } = fixture(t);
  for (const kind of ['blank', 'custom', 'codex', 'antigravity', 'claude']) terminal(kind, kind, kind === 'claude' ? 'active' : kind);
  const candidates = query.unassigned(input);
  assert.deepEqual(candidates.items.map(row => [row.title, row.running]), [['Claude Code', true], ['Antigravity', null], ['Codex', null]]);
  assert.ok(!JSON.stringify(candidates).includes('secret'));
  session('conversation', today);
  db.exec(`INSERT INTO assistant_session_progress VALUES ('conversation','conversation','会话进展')`);
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  db.prepare(`UPDATE app_daily_item SET data=json_set(data,'$.phase',json(?))`).run(JSON.stringify({ state: 'parked', since: old }));
  const parked = daily.list('parked', 'UTC', 0, 10).items;
  const link = db.prepare(`INSERT INTO app_daily_link VALUES (?,?,?,'claimed',?)`);
  assert.equal(query.running(item.id), false);
  link.run('session', 'conversation', item.id, old);
  assert.equal(query.desktop(parked).result[item.id], '会话进展');
  link.run('terminal', 'codex', item.id, old);
  assert.equal(query.running(item.id), null);
  link.run('terminal', 'claude', item.id, old);
  assert.equal(query.running(item.id), true);
  link.run('task', 'missing', item.id, old);
  for (const id of ['a', 'b', 'c']) {
    task(id);
    link.run('task', id, item.id, id === 'b' ? today : old);
    db.prepare(`INSERT INTO task_event(task_id,command_id,revision,kind,summary,occurred_at) VALUES (?,'edit',1,'update',?,?)`)
      .run(id, `进展\n ${id}`, id === 'a' ? old : '2026-03-10T00:00:00.000Z');
  }
  db.prepare(`INSERT INTO task_human_request VALUES ('q','b','pending',?)`).run(JSON.stringify({ kind: 'review', createdAt: today }));
  db.statements.length = 0;
  const page = query.desktop(parked);
  assert.equal(db.statements.length, 4);
  assert.equal(page.result[item.id], '进展 b');
  const work = page.links[item.id]!;
  assert.equal(work.find(row => row.type === 'task' && row.taskId === 'missing')?.openable, false);
  assert.equal(work.find(row => row.title === 'b')?.attention, 'review');
  assert.deepEqual(work.filter(row => row.newResult).map(row => row.title), ['conversation']);
  assert.ok(!query.desktop(parked, [{ sessionId: 'conversation', cursor: 100 }]).links[item.id]?.some(row => row.newResult));
  db.exec(`UPDATE task SET status='review' WHERE task_id='c';
    INSERT INTO task_event(task_id,command_id,revision,kind,summary,occurred_at)
      VALUES ('c','ready',2,'artifact-ready','成果待验收','2026-03-10T01:00:00.000Z'),
             ('c','rename',3,'updated','标题已更新','2026-03-11T01:00:00.000Z');`);
  assert.equal(query.desktop(parked).links[item.id]?.find(row => row.title === 'c')?.newResult, true);
  db.exec(`UPDATE app_daily_link SET linked_at='2026-03-10T02:00:00.000Z' WHERE object_id='c'`);
  assert.equal(query.desktop(parked).links[item.id]?.find(row => row.title === 'c')?.newResult, false);
  db.exec('DROP TABLE task_event');
  assert.equal(query.desktop(parked).result[item.id], '会话进展');
});

test('任务是否在跑取当前 Run；排队、待核对和待验收分别保留状态', t => {
  const { db, task, query, daily } = fixture(t);
  for (const id of ['queued', 'running', 'recovery', 'review']) task(id, today);
  db.exec(`UPDATE task SET status=task_id;
    UPDATE task SET record_json=json_set(record_json,'$.currentRunId',task_id) WHERE status IN ('running','recovery');
    INSERT INTO task_run VALUES ('running','running','running-session',0,'{"status":"running"}');
    INSERT INTO task_run VALUES ('recovery','recovery','recovery-session',0,'{"status":"recovery"}');`);
  assert.deepEqual(query.unassigned(input).items.map(row => [row.title, row.label, row.running]), [
    ['recovery', '等你查看', null], ['review', '等你验收', false], ['running', 'AI 处理中', true], ['queued', '排队中', false],
  ]);
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  db.prepare(`INSERT INTO app_daily_link VALUES ('task','recovery',?,'claimed',?)`).run(item.id, old);
  assert.equal(query.running(item.id), null);
  // 模型准入阶段 Run 已标 running，但任务仍排队，不能声称 AI 已开始处理。
  db.exec(`UPDATE task SET status='queued' WHERE task_id='recovery';
    UPDATE task_run SET record_json='{"status":"running"}' WHERE run_id='recovery'`);
  assert.equal(query.running(item.id), null);
  db.exec(`UPDATE task_run SET stop_confirmed=1 WHERE run_id='recovery'`);
  assert.equal(query.running(item.id), false);
});

async function serveDaily(t: TestContext, daily: DailyRepository, terminals?: typeof probes) {
  const access = new RemoteAccess({ enabled: false, token: '', origin: '', host: '127.0.0.1' });
  const handler = createDailyRequestHandler(daily, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, access, terminals);
  const server = createServer((req, res) => {
    if (req.headers['x-test-remote']) markDeviceRequest(req);
    void handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const url = `${origin}/api/daily`;
  const post = (path: string, data: unknown, headers: Record<string, string> = {}) => fetch(url + path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
  });
  return { url, post };
}

test('本机缺少终端时仍能查询未归入的会话和任务，已有终端归属保留且不可操作', async t => {
  const { db, daily, session, task, terminal } = fixture(t);
  session('local-session', today);
  task('local-task', today);
  terminal('private-terminal', 'codex', 'active');
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  db.prepare(`INSERT INTO app_daily_link VALUES ('terminal','private-terminal',?,'claimed',?)`).run(item.id, old);
  const { post } = await serveDaily(t, daily);
  db.statements.length = 0;
  assert.equal((await post('/unassigned', input, { origin: 'http://localhost:19' })).status, 403);
  assert.equal(db.statements.length, 0);
  const result = await post('/unassigned', input);
  assert.equal(result.status, 200);
  const page = await result.json();
  assert.ok(Check(DailyUnassignedPageSchema, page));
  assert.deepEqual(page.items.map(row => row.title), ['local-session', 'local-task']);
  assert.equal(page.total, 2);
  assert.deepEqual(page.targets, [{ id: item.id, title: item.title, revision: 1 }]);
  const desktop = await (await post('/page?view=later', [])).json();
  assert.ok(Check(DailyPageSchema, desktop));
  assert.equal(desktop.links?.[item.id]?.[0]?.openable, false);
  assert.equal(desktop.links?.[item.id]?.[0]?.running, null);
  const ref = { type: 'terminal', terminalId: 'private-terminal' } as const;
  assert.equal((await post('/links', { kind: 'ignore', commandId: 'skip', zone: 'UTC', ref })).status, 403);
  assert.throws(() => new DailyQuery(daily.work).isUnassigned(ref, 'UTC'), { status: 403 });
  assert.ok(!db.statements.some(sql => sql.includes('workspace_terminal')));
});

test('远程和手机只看基础列表、回执和冲突；缺完整 Origin 不查终端元数据', async t => {
  const { db, daily, terminal } = fixture(t);
  const item = daily.command({ kind: 'create', commandId: 'add', items: [draft] }).items[0]!;
  terminal('private-terminal', 'codex', 'active');
  terminal('candidate', 'claude');
  db.prepare(`INSERT INTO app_daily_link VALUES ('terminal','private-terminal',?,'claimed',?)`).run(item.id, old);
  const { url, post } = await serveDaily(t, daily, probes);
  db.statements.length = 0;
  for (const identity of ['x-test-remote', 'sec-ch-ua-mobile']) {
    const headers = { [identity]: '?1' };
    const page = await (await fetch(`${url}?view=later`, { headers })).json();
    assert.deepEqual(page, { items: [item], total: 1, nextOffset: null });
    assert.deepEqual(await (await post('', { kind: 'create', commandId: 'add', items: [draft] }, headers)).json(), { items: [item] });
    const conflict = await post('', { kind: 'memo', commandId: identity, revision: 9, id: item.id, memo: '笔记' }, headers);
    assert.equal(conflict.status, 409);
    const error = await conflict.json();
    assert.deepEqual(error.error.current, item);
    assert.ok(!JSON.stringify(error).includes('private-terminal'));
    // 不能查工作时只看阶段：待办一键完成，进行中仍先确认。
    const [todo, doing] = daily.command({ kind: 'create', commandId: `phases-${identity}`, items: [draft, draft] }).items;
    db.prepare(`UPDATE app_daily_item SET data=json_set(data,'$.phase',json('{"state":"doing"}')) WHERE id=?`).run(doing!.id);
    const finish = { kind: 'complete', revision: 1, completed: true };
    const confirmation = await post('', { ...finish, commandId: `ask-${identity}`, id: doing!.id }, headers);
    assert.equal(confirmation.status, 409);
    assert.deepEqual(await confirmation.json(), { error: { code: 'DAILY_CONFIRM_RUNNING', message: '完成不会停止仍在进行的工作。',
      current: { ...doing, phase: { state: 'doing' } } } });
    assert.ok(!db.statements.some(sql => /app_daily_link|workspace_terminal/.test(sql)));
    for (const [id, extra] of [[todo!.id, {}], [doing!.id, { confirmRunning: true }]] as const) {
      const finished = await post('', { ...finish, ...extra, commandId: `done-${id}`, id }, headers);
      assert.equal(finished.status, 200);
      assert.ok((await finished.json()).items[0].completedAt);
    }
    // 完成后要登记自建会话的归档，会读归属但不返回；上面已核对完成之前没有查询。
    db.statements.length = 0;
    assert.equal((await post('', { kind: 'ignore', commandId: 'no', ref: { type: 'task', taskId: 't' }, zone: 'UTC' }, headers)).status, 400);
    for (const path of ['/links', '/unassigned', '/page', '/session', '/convert', '/reference-candidates']) {
      assert.equal(allowsDevice('POST', `/api/daily${path}`), path === '/convert');
      if (identity === 'x-test-remote' && path === '/convert') {
        // 此独立 handler 未装配任务服务；设备通过权限门后应明确报告不可用。
        assert.equal((await post(path, input, headers)).status, 503);
        continue;
      }
      assert.equal((await post(path, input, headers)).status, 403);
    }
  }
  assert.ok(!db.statements.some(sql => /app_daily_link|workspace_terminal/.test(sql)));
  const denied = await (await fetch(`${url}?view=later`)).json();
  assert.equal(denied.links[item.id][0].running, null);
  assert.equal((await post('/unassigned', input, { origin: 'http://localhost:19' })).status, 403);
  assert.ok(!db.statements.some(sql => sql.includes('workspace_terminal')));
  for (const cursor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await post('/unassigned', { ...input, reads: [{ sessionId: 's', cursor }] })).status, 400);
  }
  assert.equal((await post('/unassigned', { ...input, extra: true })).status, 400);
  assert.equal((await post('/unassigned', { ...input, reads: ['x'.repeat(2 * 1024 * 1024)] })).status, 413);
  if (terminalUnavailable()) return;
  const desktop = await (await post('/page?view=later', [])).json();
  assert.ok(Check(DailyPageSchema, desktop));
  assert.equal(desktop.links?.[item.id]?.[0]?.running, true);
  assert.ok(!JSON.stringify(desktop).includes('secret'));
  const candidates = await (await post('/unassigned', input)).json();
  assert.ok(Check(DailyUnassignedPageSchema, candidates));
  assert.deepEqual(candidates.items.map(row => row.title), ['Claude Code']);
  assert.deepEqual(candidates.targets, [{ id: item.id, title: item.title, revision: 1 }]);
  const ref = { type: 'terminal', terminalId: 'candidate' };
  const claim = { kind: 'claim', commandId: 'take', target: { id: item.id, revision: 1 }, zone: 'UTC', ref };
  const responses = await Promise.all([post('/links', claim), post('/links', { ...claim, commandId: 'race' })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = responses.findIndex(r => r.status === 200);
  const receipt = await responses[winner]!.json();
  assert.deepEqual((await responses[1 - winner]!.json()).error.current, receipt.items[0]);
  assert.equal((await post('/links', { ...claim, commandId: winner ? 'race' : 'take', zone: 'Asia/Shanghai' })).status, 409);
  for (const identity of ['x-test-remote', 'sec-ch-ua-mobile']) {
    const headers = { [identity]: '?1' };
    for (const kind of ['park', 'resume']) {
      const itemNow = daily.get(item.id)!;
      const command = { kind, id: item.id, commandId: identity + kind, revision: itemNow.revision };
      const response = await post('', command, headers);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { items: [daily.get(item.id)] });
      assert.deepEqual(await (await post('', command, headers)).json(), { items: [daily.get(item.id)] });
    }
  }
});

test('未归入新建按认领时的来源项目持久化，重放不重新推断', t => {
  const { db, daily, query, session, task, terminal } = fixture(t);
  session('s'); terminal('a', 'codex');
  db.exec(`INSERT INTO project(project_id,name,default_constraints,created_at,updated_at) VALUES ('p','项目','','','');
    INSERT INTO workspace VALUES ('p',NULL,'p',''), ('before','普通工作区',NULL,'');
    UPDATE assistant_session_registry SET workspace_id='before';
    UPDATE workspace_terminal SET workspace_id='p', record_json=json_set(record_json,'$.projectId','p')`);
  task('t', today, null, 'p');
  assert.equal(query.unassigned(input).total, 3);
  db.exec(`UPDATE assistant_session_registry SET workspace_id='p'`);
  for (const ref of [{ type: 'session', sessionId: 's' }, { type: 'task', taskId: 't' }, { type: 'terminal', terminalId: 'a' }] as const) {
    const claim = { kind: 'claim', commandId: ref.type, ref, zone: 'UTC', target: { new: true, title: ref.type } } as const;
    const receipt = daily.command(claim, query);
    assert.equal(daily.get(receipt.items[0]!.id)?.projectId, 'p', ref.type);
    if (ref.type === 'session') db.exec(`UPDATE assistant_session_registry SET workspace_id='default'`);
    assert.deepEqual(daily.command(claim, query), receipt);
  }
});

test('未归入新建时无项目或项目已不存在，保存为空', t => {
  const { db, daily, query, session, task, terminal } = fixture(t);
  session('s'); task('t', today); terminal('a', 'codex');
  db.exec(`PRAGMA foreign_keys=OFF;
    UPDATE workspace_terminal SET workspace_id='gone', record_json=json_set(record_json,'$.projectId','gone');
    PRAGMA foreign_keys=ON`);
  terminal('b', 'codex');
  for (const ref of [{ type: 'session', sessionId: 's' }, { type: 'task', taskId: 't' },
    { type: 'terminal', terminalId: 'a' }, { type: 'terminal', terminalId: 'b' }] as const) {
    const item = daily.command({ kind: 'claim', commandId: JSON.stringify(ref), ref, zone: 'UTC',
      target: { new: true, title: ref.type } }, query).items[0]!;
    assert.equal(daily.get(item.id)?.projectId, null);
  }
});

test('认领不覆盖新建时显式选择的项目或已有事项的项目', t => {
  const { db, daily, query, task } = fixture(t);
  db.exec(`INSERT INTO project(project_id,name,default_constraints,created_at,updated_at) VALUES ('p','来源','','',''), ('other','其他','','','')`);
  task('invalid', today, null, 'p');
  assert.throws(() => daily.command({ kind: 'claim', commandId: 'invalid', ref: { type: 'task', taskId: 'invalid' },
    zone: 'UTC', target: { new: true, title: '事项', projectId: 'gone' } }, query), /项目不存在/);
  for (const projectId of [null, 'other']) {
    for (const existing of [false, true]) {
      const taskId = `${projectId}-${existing}`;
      task(taskId, today, null, 'p');
      const claim = { kind: 'claim', commandId: taskId, ref: { type: 'task', taskId }, zone: 'UTC' } as const;
      const target = { new: true, title: '事项', projectId } as const;
      const item = existing && daily.command({ kind: 'create', commandId: `add-${taskId}`, items: [{ ...draft, projectId }] }).items[0]!;
      const result = daily.command({ ...claim, target: item ? { id: item.id, revision: item.revision } : target }, query);
      assert.equal(daily.get(result.items[0]!.id)?.projectId, projectId);
    }
  }
});

test('认领与忽略互斥，收起后保留阶段，确认完成不停工作，只在提交后通知', t => {
  const { db, daily, query, session, task } = fixture(t);
  session('running', today, false);
  task('one', today);
  const events = new WorkbenchEvents();
  const changes: unknown[] = [];
  events.subscribe(event => changes.push([event, db.isTransaction]));
  const service = new DailyService(daily, events);
  const ref = { type: 'session', sessionId: 'running' } as const;
  const claim = { kind: 'claim', commandId: 'claim', ref, zone: 'UTC', target: { new: true, title: '事项', projectId: null } } as const;
  const item = service.command(claim, query).items[0]!;
  const id = item.id;
  assert.deepEqual([item.phase.state, item.date, item.revision], ['doing', null, 1]);
  assert.deepEqual(service.command(claim, query), { items: [item] });
  assert.throws(() => service.command({ ...claim, commandId: 'other' }, query), { status: 409 });
  const ignore = { kind: 'ignore', commandId: 'skip', zone: 'UTC', ref } as const;
  assert.throws(() => service.command(ignore, query), { status: 409 });
  assert.deepEqual(changes, [[{ type: 'daily.changed', seq: 1 }, false]]);
  const park = { kind: 'park', commandId: 'park', id, revision: 1, reason: ' 等待 ' } as const;
  const parked = service.command(park, query).items[0]!;
  assert.deepEqual(parked.phase, { state: 'parked', since: today, reason: '等待' });
  assert.throws(() => service.command({ ...park, reason: '修改' }, query), { status: 409 });
  const more = service.command({ ...claim, commandId: 'more', target: { id, revision: 2 }, ref: { type: 'task', taskId: 'one' } }, query);
  assert.deepEqual(more.items[0]?.phase, parked.phase);
  const complete = { kind: 'complete', commandId: 'complete', id, revision: 3, completed: true } as const;
  assert.throws(() => service.command(complete, query), { status: 409, code: 'DAILY_CONFIRM_RUNNING' });
  assert.equal(changes.length, 3);
  service.command({ ...complete, commandId: 'confirmed', confirmRunning: true }, query);
  assert.equal(query.running(id), true);
  assert.deepEqual(daily.pendingSessionActions(), []);
  service.command({ ...complete, commandId: 'undo', completed: false, revision: 4 }, query);
  const removed = service.command({ kind: 'unlink', commandId: 'unlink', id, revision: 5, ref }, query);
  assert.deepEqual(removed.items[0]?.phase, parked.phase);
  assert.equal(query.isUnassigned(ref, 'UTC'), true);
  assert.deepEqual(service.command(ignore, query), { items: [] });
  assert.throws(() => service.command({ ...claim, commandId: 'again' }, query), { status: 409 });
  service.command({ kind: 'resume', commandId: 'resume', id, revision: 6 }, query);
  assert.deepEqual(daily.get(id)?.phase, { state: 'doing' });
  const remove = { kind: 'delete', commandId: 'remove', id, revision: 7 } as const;
  service.command(remove, query);
  assert.deepEqual(service.command(remove, query), { items: [] });
  assert.deepEqual(daily.work.links([id]), []);
});
