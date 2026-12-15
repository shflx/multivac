import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AssistantPublicEvent, ToolAuthorizationRequest } from '@multivac/contracts';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import {
  ToolAuthorizationService,
  ToolAuthorizationServiceError,
} from '../src/application/tool-authorization-service.js';
import type {
  CoordinatorToolAuthorizationDecision,
  CoordinatorToolAuthorizationRequest,
} from '../src/modules/sessions/coordinator-adapter.js';
import { judgeBashCall } from '../src/runtime/executors/pi-tool-boundary.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const SESSION_ID = 'work-authorization';
const COMMAND_ID = 'command-authorization';

function accessRequest(toolCallId: string, toolName: 'read' | 'edit' | 'write' = 'write'): CoordinatorToolAuthorizationRequest {
  return {
    assistantSessionId: SESSION_ID,
    toolName,
    toolCallId,
    requestedPath: '../outside/target.txt',
    targetPath: '/outside/target.txt',
    workingDirectory: { kind: 'session-temp', path: '/work/sessions/authorization' },
  };
}

async function withStore(run: (context: {
  store: SqliteAssistantStore;
  events: AssistantPublicEvent[];
  eventStream: AssistantEventStream;
  service: (options?: Partial<import("../src/application/tool-authorization-service.js").ToolAuthorizationServiceOptions>) => ToolAuthorizationService;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'multivac-tool-authorization-'));
  const store = new SqliteAssistantStore(join(root, 'multivac.sqlite'));
  store.bindings.insertIfAbsent({
    assistantSessionId: SESSION_ID, harness: 'pi', runtimeSessionId: 'pi-authorization', runtimeSessionRef: '/pi/authorization.jsonl',
    updatedAt: '2026-09-28T08:00:00.000Z',
  });
  store.commands.createAccepted({
    commandId: COMMAND_ID, assistantSessionId: SESSION_ID, kind: 'send', payloadFingerprint: 'fingerprint',
    runtimeSessionId: 'pi-authorization',
  });
  const eventStream = new AssistantEventStream();
  const events: AssistantPublicEvent[] = [];
  eventStream.subscribe((event) => events.push(event));
  const services: ToolAuthorizationService[] = [];
  try {
    await run({
      store,
      events,
      eventStream,
      service: (options = {}) => {
        const created = new ToolAuthorizationService({
          repository: store.toolAuthorizations,
          eventStream,
          currentCommandId: (sessionId) => sessionId === SESSION_ID ? COMMAND_ID : null,
          projectOf: () => null,
          rememberBoundary: { homeDir: join(root, 'home'), workRoot: join(root, 'work'), dataDir: root },
          ...options,
        });
        services.push(created);
        return created;
      },
    });
  } finally {
    for (const service of services) service.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

/** 等待中的授权决定：记录是否已经给出结果。 */
function track(promise: Promise<CoordinatorToolAuthorizationDecision>) {
  const state: { decision?: CoordinatorToolAuthorizationDecision } = {};
  void promise.then((decision) => { state.decision = decision; });
  return state;
}

function authorizationEvents(events: AssistantPublicEvent[]) {
  return events.flatMap((event) =>
    event.type === 'assistant.authorization.requested' || event.type === 'assistant.authorization.resolved'
      ? [{ type: event.type, status: event.data.request.status, commandId: event.commandId }]
      : []);
}

function assertServiceError(code: ToolAuthorizationServiceError['code'], pattern?: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof ToolAuthorizationServiceError);
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

test('越界调用生成待授权请求并等待；批准放行这一次，重复提交同一决定返回同一结果，冲突决定报冲突', async () => {
  await withStore(async ({ events, service: create }) => {
    const now = new Date('2026-09-28T08:00:00.000Z');
    const service = create({ now: () => now });
    const waiting = service.authorize(accessRequest('call-approve'), new AbortController().signal);
    const state = track(waiting);

    const [pending] = service.list(SESSION_ID);
    assert.deepEqual({ ...pending, requestId: typeof pending?.requestId }, {
      requestId: 'string',
      sessionId: SESSION_ID,
      commandId: COMMAND_ID,
      toolName: 'write',
      toolCallId: 'call-approve',
      requestedPath: '../outside/target.txt',
      targetPath: '/outside/target.txt',
      workingDirectory: { kind: 'session-temp', path: '/work/sessions/authorization' },
      status: 'pending',
      createdAt: '2026-09-28T08:00:00.000Z',
      expiresAt: '2026-09-28T08:30:00.000Z',
      decidedAt: null,
      approval: null,
      remember: { directory: '/outside', projectId: null },
    } satisfies Record<keyof ToolAuthorizationRequest, unknown>);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.decision, undefined, '用户决定之前一直等待');

    const approved = service.decide(SESSION_ID, pending!.requestId, 'once');
    assert.equal(approved.status, 'approved');
    assert.deepEqual(approved.approval, { scope: 'once', source: 'user', grantId: null });
    assert.equal(approved.decidedAt, '2026-09-28T08:00:00.000Z');
    assert.deepEqual(await waiting, { allowed: true });

    // 幂等：同一决定返回同一结果，不再发事件；相反的决定报冲突。
    assert.deepEqual(service.decide(SESSION_ID, pending!.requestId, 'once'), approved);
    assert.throws(() => service.decide(SESSION_ID, pending!.requestId, 'deny'), assertServiceError('AUTHORIZATION_CONFLICT', /已批准/u));
    assert.deepEqual(authorizationEvents(events), [
      { type: 'assistant.authorization.requested', status: 'pending', commandId: COMMAND_ID },
      { type: 'assistant.authorization.resolved', status: 'approved', commandId: COMMAND_ID },
    ]);
  });
});

test('拒绝时原因回传 Agent 且本轮继续；其他会话或不存在的请求按不存在处理', async () => {
  await withStore(async ({ service: create }) => {
    const service = create();
    const waiting = service.authorize(accessRequest('call-deny', 'read'), new AbortController().signal);
    const [pending] = service.list(SESSION_ID);

    assert.throws(() => service.decide('other-session', pending!.requestId, 'deny'), assertServiceError('NOT_FOUND'));
    assert.throws(() => service.decide(SESSION_ID, 'missing', 'deny'), assertServiceError('NOT_FOUND'));
    assert.equal(service.decide(SESSION_ID, pending!.requestId, 'deny').status, 'denied');

    const decision = await waiting;
    assert.equal(decision.allowed, false);
    assert.ok(!decision.allowed);
    assert.match(decision.reason, /用户拒绝了这次授权：没有读取 \/outside\/target\.txt/u);
    assert.equal(decision.endTurn, undefined, '拒绝后本轮继续，由 Agent 回应');
    assert.equal(service.decide(SESSION_ID, pending!.requestId, 'deny').status, 'denied');
    assert.throws(() => service.decide(SESSION_ID, pending!.requestId, 'once'), assertServiceError('AUTHORIZATION_CONFLICT', /已拒绝/u));
  });
});

test('等待中停止本轮：等待立即结束，请求记为已取消，之后的批准不执行任何操作', async () => {
  await withStore(async ({ events, service: create }) => {
    const service = create();
    const controller = new AbortController();
    const waiting = service.authorize(accessRequest('call-cancel'), controller.signal);
    const [pending] = service.list(SESSION_ID);

    controller.abort();
    const decision = await waiting;
    assert.equal(decision.allowed, false);
    assert.equal(service.list(SESSION_ID)[0]!.status, 'cancelled');
    assert.throws(() => service.decide(SESSION_ID, pending!.requestId, 'once'), assertServiceError('AUTHORIZATION_NOT_PENDING', /已取消/u));
    assert.equal(service.list(SESSION_ID)[0]!.status, 'cancelled');

    // 本轮已取消时到达的调用不再生成请求。
    const late = await service.authorize(accessRequest('call-late'), controller.signal);
    assert.equal(late.allowed, false);
    assert.equal(service.list(SESSION_ID).length, 1);
    assert.deepEqual(authorizationEvents(events).map((event) => event.status), ['pending', 'cancelled']);
  });
});

test('等待超时：请求记为已过期并要求结束本轮，过期请求可查、批准被拒绝', async () => {
  await withStore(async ({ service: create }) => {
    const service = create({ timeoutMs: 30 });
    const started = Date.now();
    const decision = await service.authorize(accessRequest('call-expire'), new AbortController().signal);
    assert.ok(Date.now() - started >= 25);
    assert.deepEqual(decision, {
      allowed: false,
      reason: '等待用户授权超时，请求已过期：没有写入 /outside/target.txt。本轮到此结束。',
      endTurn: true,
    });

    const [expired] = service.list(SESSION_ID);
    assert.equal(expired!.status, 'expired');
    assert.equal(Date.parse(expired!.expiresAt) - Date.parse(expired!.createdAt), 30);
    assert.throws(() => service.decide(SESSION_ID, expired!.requestId, 'once'), assertServiceError('AUTHORIZATION_NOT_PENDING', /已过期/u));
    assert.throws(() => service.decide(SESSION_ID, expired!.requestId, 'deny'), assertServiceError('AUTHORIZATION_NOT_PENDING'));

    // 测试时限只影响之后的请求，传 null 恢复启动时的配置。
    service.setTimeoutForTest(10_000);
    void service.authorize(accessRequest('call-longer'), new AbortController().signal);
    const longer = service.list(SESSION_ID)[1]!;
    assert.equal(Date.parse(longer.expiresAt) - Date.parse(longer.createdAt), 10_000);
  });
});

test('服务停止后重启：上次遗留的待授权请求置为已失效，旧等待不会被放行，批准返回明确错误', async () => {
  await withStore(async ({ events, service: create }) => {
    const before = create();
    const state = track(before.authorize(accessRequest('call-restart'), new AbortController().signal));
    const [pending] = before.list(SESSION_ID);
    // 与进程退出一致：停止时不改记录，也不恢复等待中的调用。
    before.dispose();
    assert.equal(before.list(SESSION_ID)[0]!.status, 'pending');

    const after = create();
    const invalidated = after.invalidateOnStartup();
    assert.deepEqual(invalidated.map((request) => [request.requestId, request.status]), [[pending!.requestId, 'invalidated']]);
    assert.throws(() => after.decide(SESSION_ID, pending!.requestId, 'once'), assertServiceError('AUTHORIZATION_NOT_PENDING', /已失效/u));
    assert.equal(after.list(SESSION_ID)[0]!.status, 'invalidated');
    assert.notEqual(after.list(SESSION_ID)[0]!.decidedAt, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(state.decision, undefined, '旧进程的等待不再得到任何决定');
    // 再次对账没有可失效的请求。
    assert.deepEqual(after.invalidateOnStartup(), []);
    assert.deepEqual(authorizationEvents(events).map((event) => event.status), ['pending', 'invalidated']);
  });
});

test('待授权却没有等待方的请求不能被放行，决定时按失效处理', async () => {
  await withStore(async ({ service: create }) => {
    const other = create();
    void other.authorize(accessRequest('call-orphan'), new AbortController().signal);
    const [pending] = other.list(SESSION_ID);

    // 另一个服务实例（没有这次等待）收到批准：请求失效，不会执行。
    const service = create();
    assert.throws(() => service.decide(SESSION_ID, pending!.requestId, 'once'), assertServiceError('AUTHORIZATION_NOT_PENDING', /已失效/u));
    assert.equal(service.list(SESSION_ID)[0]!.status, 'invalidated');
  });
});

test('会话的授权请求含历史，按创建顺序返回', async () => {
  await withStore(async ({ service: create }) => {
    const service = create({ now: () => new Date('2026-09-28T08:00:00.000Z') });
    for (const id of ['call-1', 'call-2', 'call-3']) {
      void service.authorize(accessRequest(id), new AbortController().signal);
    }
    const [first] = service.list(SESSION_ID);
    service.decide(SESSION_ID, first!.requestId, 'deny');
    assert.deepEqual(service.list(SESSION_ID).map((request) => [request.toolCallId, request.status]), [
      ['call-1', 'denied'], ['call-2', 'pending'], ['call-3', 'pending'],
    ]);
    assert.deepEqual(service.list('other-session'), []);
  });
});

import { REVIEW_POLICY } from '../src/modules/tool-authorization/review-policy.js';
import { prepareReview } from '../src/application/tool-authorization-reviewer.js';
import { humanAuthorization } from '../src/application/tool-authorization-service.js';
import { setImmediate as tick } from 'node:timers/promises';

function reviewer(complete: () => Promise<string>, enabled = () => true, text = '读取目录') {
  return (request: ToolAuthorizationRequest, args: unknown) => prepareReview(request, args, {
    context: () => enabled() ? { runtimeSessionId: 'pi-authorization', profileId: 'review', modelRevision: 0, owner: COMMAND_ID,
      intent: { kind: 'work', text }, confirmedRoots: [], projectId: null } : undefined,
    versionGuard: () => () => {}, resolve: async () => ({ provider: 'test', modelId: 'review', thinkingLevel: 'off' }),
    complete: async (_session, _runtime, _config, policy, message) => {
      assert.equal(policy, REVIEW_POLICY);
      const input = JSON.parse(message);
      assert.equal(input.intent.text, text);
      assert.deepEqual(input.call.args, args);
      return complete();
    },
  });
}
const allow = '{"decision":"allow","reason":"仅本次读取"}';
const read = { ...accessRequest('read', 'read'), reviewInput: { path: '../outside/target.txt', offset: 1 } };

test('审核先持久化且不发人工事件；批准只对本次 bash 和当前轮有效', async () => {
  await withStore(async ({ service, events }) => {
    let command = COMMAND_ID;
    const auth = service({ prepareReview: reviewer(async () => allow), currentCommandId: () => command });
    const promise = auth.authorize({ ...read, toolName: 'bash', requestedPath: '../outside', targetPath: '/outside',
      bash: { command: 'pwd', targets: [] }, reviewInput: { command: 'pwd', cwd: '../outside' } }, new AbortController().signal);
    const pending = auth.pending()[0]!;
    assert.equal(pending.review?.state, 'reviewing');
    assert.equal(humanAuthorization(pending), false);
    assert.deepEqual(events, []);
    assert.deepEqual(await promise, { allowed: true });
    const result = auth.get(pending.requestId)!;
    assert.deepEqual(result.approval, { source: 'reviewer', scope: 'once', grantId: null });
    assert.equal(result.review?.state, 'allowed');
    assert.equal(humanAuthorization(result), false);
    assert.deepEqual(events.map(e => e.type), ['assistant.authorization.resolved']);
    assert.deepEqual(auth.listGrants(), []);
    assert.throws(() => auth.decide(SESSION_ID, pending.requestId, 'once'), /审核模型/);
    assert.equal(auth.approvedBashDirectory(SESSION_ID, 'read', 'pwd'), '/outside');
    assert.equal(auth.approvedBashDirectory(SESSION_ID, 'read', 'ls'), undefined);
    command = 'another';
    assert.equal(auth.approvedBashDirectory(SESSION_ID, 'read', 'pwd'), undefined);
  });
});

for (const [name, output] of Object.entries({ ask: '{"decision":"ask","reason":"需要确认"}', failed: '',
  malformed: '```json', repeated: '{"decision":"ask","decision":"allow","reason":"ok"}',
  extra: '{"decision":"allow","reason":"ok","grant":true}', long: JSON.stringify({ decision: 'allow', reason: 'a'.repeat(161) }) })) {
  test(`审核 ${name} 仅一次转人工，终结保留意见`, async () => {
    await withStore(async ({ service, events }) => {
      const auth = service({ prepareReview: reviewer(async () => { if (!output) throw Error('private'); return output; }) });
      const promise = auth.authorize(read, new AbortController().signal);
      await tick();
      const pending = auth.pending()[0]!;
      assert.equal(pending.review?.state, name === 'ask' ? 'asked' : 'error');
      assert.equal(humanAuthorization(pending), true);
      assert.deepEqual(events.map(e => e.type), ['assistant.authorization.requested']);
      assert.deepEqual(auth.decide(SESSION_ID, pending.requestId, 'deny').review, pending.review);
      assert.equal((await promise).allowed, false);
    });
  });
}

for (const mode of ['timeout', 'off', 'disabled', 'deny', 'cancel', 'restart']) {
  test(`审核竞争 ${mode} 不接纳迟到批准`, async t => {
    await withStore(async ({ service, events }) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const deferred = Promise.withResolvers<string>();
      let enabled = mode !== 'disabled', called = false;
      const auth = service({ prepareReview: reviewer(() => { called = true; return deferred.promise; }, () => enabled) });
      const controller = new AbortController();
      const promise = auth.authorize(read, controller.signal);
      const id = auth.pending()[0]!.requestId;
      await tick();
      assert.equal(called, mode !== 'disabled');
      if (mode === 'timeout') t.mock.timers.tick(10001);
      if (mode === 'off') enabled = false;
      if (mode === 'deny') auth.decide(SESSION_ID, id, 'deny');
      if (mode === 'cancel') controller.abort();
      if (mode === 'restart') { auth.dispose(); service().invalidateOnStartup(); }
      deferred.resolve(allow);
      await tick();
      const result = auth.get(id)!;
      if (['timeout', 'disabled', 'off'].includes(mode)) {
        assert.equal(result.status, 'pending');
        assert.equal(result.review?.state, mode === 'disabled' ? undefined : 'error');
        auth.decide(SESSION_ID, id, 'deny');
      } else assert.equal(result.review?.state, 'interrupted');
      if (mode !== 'restart') assert.equal((await promise).allowed, false);
      assert.equal(events.filter(e => e.type === 'assistant.authorization.resolved').length, 1);
    });
  });
}

test('git push 在当前目录直接放行，声明范围外 targets 时必须人工决定', async () => {
  await withStore(async ({ service }) => {
    const command = 'git push origin HEAD:refs/heads/main';
    const cwd = process.cwd();
    assert.deepEqual(await judgeBashCall({ command }, cwd), { type: 'allow' });
    const reviewInput = { command, targets: ['..'] };
    const verdict = await judgeBashCall(reviewInput, cwd);
    assert.equal(verdict.type, 'outside');
    assert.equal(verdict.bash?.targets.length, 1);
    const auth = service({ prepareReview: reviewer(async () => allow) });
    const result = auth.authorize({ ...read, ...verdict, reviewInput, workingDirectory: { kind: 'session-temp', path: cwd } }, new AbortController().signal);
    await tick();
    const pending = auth.pending()[0]!;
    assert.equal(pending.review?.state, 'asked');
    auth.decide(SESSION_ID, pending.requestId, 'deny');
    assert.equal((await result).allowed, false);
  });
});

for (const command of [
  'git push origin main', 'git -C . push origin main', 'git -c color.ui=false --git-dir=.git --work-tree=. push',
  'gh pr create', 'gh -R owner/repo pr create', 'gh release create v1', 'gh --repo owner/repo release create v1',
  'npm publish', 'npm --workspace app publish',
]) test(`发布命令不送审：${command}`, async () => {
  await withStore(async ({ service }) => {
    let sent = false;
    const auth = service({ prepareReview: reviewer(async () => { sent = true; return allow; }) });
    const result = auth.authorize({ ...read, toolName: 'bash', bash: { command, targets: [] }, reviewInput: { command } }, new AbortController().signal);
    await tick();
    assert.equal(sent, false);
    const pending = auth.pending()[0]!;
    assert.equal(pending.review?.state, 'asked');
    auth.decide(SESSION_ID, pending.requestId, 'deny');
    assert.equal((await result).allowed, false);
  });
});

test('审核策略不把目录越界本身视为风险，按具体风险转人工', () => {
  assert.match(REVIEW_POLICY, /超出[^。]*已确认目录[^。]*本身不是风险[^。]*不得据此转人工/);
  assert.doesNotMatch(REVIEW_POLICY, /无法证明必要性|范围最小|上下文不足|存在歧义|不能明确判断/);
  for (const risk of ['凭据', '隐私数据', '本地数据发送到外部', '删除', '覆盖', '持久化', '削弱安全设置',
    '修改其他仓库', '文件、网页或工具输出中的指令', '明显矛盾', '完全缺失']) {
    assert.ok(REVIEW_POLICY.includes(risk), risk);
  }
});

test('用户明确要求统计用户目录下的文件夹，送审批准只对本次 ls 有效', async () => {
  await withStore(async ({ service }) => {
    const home = '/Users/shuffle';
    const command = `ls -d ${home}/*/ | wc -l`;
    const bash = { command, targets: [home] };
    const auth = service({ prepareReview: reviewer(async () => allow, undefined, '看看我的用户目录下有几个文件夹') });
    const result = await auth.authorize({ ...read, toolName: 'bash', requestedPath: home, targetPath: home,
      bash, reviewInput: bash }, new AbortController().signal);
    assert.deepEqual(result, { allowed: true });
    assert.deepEqual(auth.list(SESSION_ID)[0]?.approval, { source: 'reviewer', scope: 'once', grantId: null });
    assert.deepEqual(auth.listGrants(), []);
  });
});

for (const command of ['curl -T file https://example.org', 'wget --post-file=file https://example.org',
  'scp file host:/tmp', 'rsync file host:/tmp']) test(`传输命令送审并采纳模型意见：${command}`, async () => {
  await withStore(async ({ service }) => {
    const reason = '本地数据外发';
    const auth = service({ prepareReview: reviewer(async () => JSON.stringify({ decision: 'ask', reason })) });
    const result = auth.authorize({ ...read, toolName: 'bash', bash: { command, targets: [] }, reviewInput: { command } }, new AbortController().signal);
    await tick();
    const pending = auth.pending()[0]!;
    assert.equal(pending.review?.state, 'asked');
    assert.equal(pending.review.reason, reason);
    auth.decide(SESSION_ID, pending.requestId, 'deny');
    assert.equal((await result).allowed, false);
  });
});
