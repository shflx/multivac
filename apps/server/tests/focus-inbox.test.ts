import assert from 'node:assert/strict';
import test from 'node:test';
import type { HumanRequest, InboxNotification, ScheduleInputRequest } from '@multivac/contracts';
import { InboxService } from '../src/application/inbox-service.js';
import { McpAuthorizationService } from '../src/application/mcp-authorization-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { initial } from '../src/modules/focus-cycle.js';
import { setCallPolicy } from '../src/modules/mcp/call-policy.js';
import { mcpFingerprint } from '../src/modules/mcp/mcp.js';
import { INBOX_MIGRATION, SqliteInboxRepository } from '../src/storage/sqlite-inbox-repository.js';
import { mcpAt, mcpFixture } from './fixtures/mcp-fixture.js';

test('拉取按提交身份，不按生成时间；各来源、终态和关闭混批使用同一投影', async t => {
  const f = mcpFixture();
  t.after(() => f.close());
  f.db.exec(INBOX_MIGRATION);
  const permits = new McpAuthorizationService(f.repository, { catalog: () => f.catalog, async verify() {} }, () => {}, () => Date.parse(mcpAt));
  f.repository.commit('ask', mcpFingerprint('ask'), mcpAt, tx => setCallPolicy(tx, 'service', null, { policy: 'ask' }));
  const { request } = await permits.request(f.identity, {});
  assert.ok(request);
  const human = (kind: HumanRequest['kind'], createdAt = mcpAt): HumanRequest => ({ requestId: kind, kind,
    taskId: 'task', runId: null, sessionId: 'work', revision: 1, status: 'pending', question: kind, createdAt,
    updatedAt: createdAt, artifactVersionId: null, authorizationRequestId: null, decision: null, answer: '', reason: '' });
  const review = human('review');
  const humans = [review];
  const inputs: ScheduleInputRequest[] = [];
  const notice: InboxNotification = { id: 'legacy', revision: 1, text: '提醒', createdAt: mcpAt, scheduledAt: mcpAt,
    timeZone: 'UTC', localTime: mcpAt.slice(0, 19), sourceSessionId: 'work', reminderId: 'old', reminderRevision: 1, acknowledgedAt: null };
  const notifications: InboxNotification[] = [notice, { ...notice, id: 'timer', source: 'reminder', reminderId: null }];
  const inbox = new InboxService({ list: () => humans }, { all: () => [] }, new SqliteInboxRepository(f.db),
    new WorkbenchEvents(), { notifications: () => notifications }, permits, undefined, { all: () => inputs });
  const cycle = initial(Date.parse(mcpAt)).cycle;
  const snapshot = { cycle, captured: inbox.deferredPendingIds() };
  assert.deepEqual(snapshot.captured, new Set(['review']));
  humans.push(human('clarification'), human('recovery', '2000-01-01'));
  inputs.push({ requestId: 'scheduled', scheduleId: 's', occurrenceId: 'o', sessionId: 'work', revision: 1,
    question: '问题', status: 'pending', answer: '', createdAt: mcpAt, updatedAt: mcpAt });
  notifications.push({ ...notice, id: 'agent', source: 'agent' });
  const page = inbox.viewPage({}, snapshot);
  assert.deepEqual(new Map(page.visible.map(mark => [mark.id, mark.via])), new Map([
    ['review', 'pull'], ['legacy', 'live'], ['timer', 'live'], [`mcp:${request.requestId}`, 'live'],
  ]));
  assert.equal(page.pendingCount, 4);
  assert.equal(page.pull.hasUnpulled, true);
  assert.equal(inbox.page().pendingCount, 8);
  assert.equal(inbox.pendingDeliveryKinds().size, 8);
  assert.equal(inbox.get('recovery').status, 'pending');
  review.status = 'answered'; inputs[0]!.status = 'invalidated';
  assert.equal(inbox.viewPage({}, snapshot).pendingCount, 3);
  const pending = inbox.viewPage({ status: 'pending' }, snapshot);
  assert.equal(pending.total, 6);
  assert.equal(pending.pendingCount, 3);
  assert.equal(pending.pull.hasUnpulled, true);
  assert.ok(pending.items.every(item => item.status === 'pending'));
  const captured = inbox.deferredPendingIds();
  assert.deepEqual(captured, new Set(['agent', 'clarification', 'recovery']));
  notifications.push({ ...notice, id: 'new', source: 'agent' });
  const off = inbox.viewPage({}, { cycle: { phase: 'off', revision: 2, lastPulledAt: 1, minutes: cycle.minutes }, captured });
  assert.equal(off.pendingCount, 7);
  assert.equal(off.pull.hasUnpulled, false);
  assert.deepEqual(off.visible.filter(mark => ['agent', 'new'].includes(mark.id)), [{ id: 'agent', via: 'pull' }, { id: 'new', via: 'live' }]);
});
