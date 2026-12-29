import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { HumanRequest, ToolAuthorizationRequest } from '@multivac/contracts';
import { initial } from '../src/modules/focus-cycle.js';
import { InboxService } from '../src/application/inbox-service.js';
import type { HumanRequestService } from '../src/application/human-request-service.js';
import type { ToolAuthorizationService } from '../src/application/tool-authorization-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { INBOX_MIGRATION, SqliteInboxRepository } from '../src/storage/sqlite-inbox-repository.js';

test('完整集合先去重排序再分页，查看不减少待处理，草稿冲突保留原值', () => {
  const db = new DatabaseSync(':memory:'); db.exec(INBOX_MIGRATION);
  const states = new SqliteInboxRepository(db);
  const human = (id: string): HumanRequest => ({ requestId: id, kind: 'clarification', taskId: 'task', runId: null, sessionId: 'work', revision: 1, status: 'pending', question: id, createdAt: id, updatedAt: id, artifactVersionId: null, authorizationRequestId: null, decision: null, answer: '', reason: '' });
  const auth: ToolAuthorizationRequest = { requestId: 'a', sessionId: 'global-coordinator', commandId: 'c', toolName: 'read', toolCallId: 't', requestedPath: '/a', targetPath: '/a', workingDirectory: { kind: 'temporary', path: '/work' }, status: 'pending', createdAt: '0000', expiresAt: '9999', decidedAt: null, approval: null, remember: null };
  const humans = Array.from({ length: 105 }, (_, i) => human(String(i).padStart(4, '0')));
  humans.push({ ...human('mirror'), kind: 'authorization', authorizationRequestId: 'a' });
  const service = new InboxService({ list: () => humans } as unknown as HumanRequestService, { all: () => [auth] } as unknown as ToolAuthorizationService, states, new WorkbenchEvents());
  try {
    auth.review = { state: 'reviewing', profileId: 'fast' };
    assert.equal(service.page().pendingCount, 105);
    assert.throws(() => service.get('authorization:a'), /不存在/);
    auth.review = { state: 'asked', model: { profileId: 'fast' }, reason: '需确认', elapsedMs: 40 };
    const page = service.page({ limit: 100 });
    assert.equal(page.pendingCount, 106); assert.equal(page.total, 106); assert.equal(page.nextOffset, 100);
    assert.equal(page.items.filter((item) => item.kind === 'authorization').length, 1);
    assert.equal(service.get('authorization:a').taskId, 'task');
    assert.equal(service.page({ offset: 100 }).items.length, 6);
    const cycle = initial(0).cycle;
    const snapshot = { cycle, captured: new Set<string>() };
    const hidden = service.viewPage({}, snapshot);
    assert.equal(hidden.pendingCount, 1);
    assert.equal(hidden.pull.hasUnpulled, true);
    assert.deepEqual(hidden.visible, [{ id: 'authorization:a', via: 'live' }]);
    const captured = service.deferredPendingIds();
    assert.equal(captured.size, 105);
    const tail = service.viewPage({ offset: 100 }, { cycle, captured });
    assert.equal(tail.pendingCount, 106);
    assert.equal(tail.visible.length, 6);
    assert.equal(tail.pull.hasUnpulled, false);
    assert.equal(service.pendingDeliveryKinds().size, 106);
    service.updateState('authorization:a', { revision: 0, seen: true, draft: '原草稿' });
    assert.equal(service.page().pendingCount, 106); assert.equal(service.page().unseenCount, 105);
    assert.throws(() => service.updateState('authorization:a', { revision: 0, draft: '过期覆盖' }), /另一窗口/);
    assert.equal(new SqliteInboxRepository(db).get('authorization:a').draft, '原草稿');
    auth.status = 'expired';
    assert.equal(service.page().pendingCount, 105);
    assert.equal(service.get('authorization:a').status, 'expired');
    assert.equal(service.viewPage({}, snapshot).pendingCount, 0);
    assert.throws(() => service.page({ limit: 101 }), /查询无效/);
    states.claimCommand('cmd', 'same-input'); states.claimCommand('cmd', 'same-input');
    assert.throws(() => states.claimCommand('cmd', 'different-input'), /同一命令/);
  } finally { db.close(); }
});

test('模型通道拒绝目录授权和不存在的请求，不修改查看状态', async () => {
  const db = new DatabaseSync(':memory:'); db.exec(INBOX_MIGRATION);
  let decisions = 0;
  const auth = { requestId: 'a', sessionId: 'global-coordinator', status: 'pending', createdAt: '2026-01-01', toolName: 'read', targetPath: '/target', approval: null } as ToolAuthorizationRequest;
  const service = new InboxService({ list: () => [] } as unknown as HumanRequestService, { all: () => [auth], decide: () => { decisions++; } } as unknown as ToolAuthorizationService, new SqliteInboxRepository(db), new WorkbenchEvents());
  try {
    for (const decision of ['once', 'deny'] as const) await assert.rejects(service.respond('authorization:a', { commandId: decision, revision: 1, decision }), /只能由用户在界面/);
    assert.equal(decisions, 0); assert.equal(service.get('authorization:a').state.seen, false);
    assert.throws(() => service.get('missing'), /不存在/);
  } finally { db.close(); }
});
