import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { AssistantPageState, ToolAuthorizationRequest } from '@multivac/contracts';
import { beginMobileSession, endMobileSession } from '../src/data/mobile-runtime.js';
import { SessionPersistence } from '../src/features/assistant/session-persistence.js';

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {};' };
    return nextLoad(url, context);
  },
});
const { decisionOptions } = await import('../src/features/assistant/authorization-card.js');
hooks.deregister();

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => values.clear(),
  };
}

test('全局与各工作会话的离线草稿互不覆盖', t => {
  t.after(endMobileSession);
  const storage = memory();
  beginMobileSession('a', () => storage);

  const page = (draft: string) => ({ draft, quote: null, revision: 1 }) as unknown as AssistantPageState;
  const sessions = ['global-coordinator', 'work-1', 'work-2'].map(id => new SessionPersistence(id));
  sessions.forEach((session, index) => session.writeMobileDraft(page(`草稿 ${index}`), index, null));
  assert.deepEqual(sessions.map(session => session.readMobileDraft()?.text), ['草稿 0', '草稿 1', '草稿 2']);

  // 一个会话保存成功只清除自己的草稿。
  sessions[1]!.writeMobileDraft(page(''), 2, null, true);
  assert.deepEqual(sessions.map(session => session.readMobileDraft()?.text), ['草稿 0', undefined, '草稿 2']);
});

test('手机授权只有拒绝和仅允许这一次，电脑选项不变', () => {
  const request = { remember: { directory: '/project', projectId: 'p' } } as unknown as ToolAuthorizationRequest;
  assert.deepEqual(decisionOptions(request, true).map(option => [option.decision, option.label]),
    [['deny', '拒绝'], ['once', '仅允许这一次']]);
  assert.deepEqual(decisionOptions(request).map(option => option.decision), ['deny', 'once', 'session', 'project']);
});
