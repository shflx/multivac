import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { deviceRouteAllowed, deviceRouteStatus, remoteBodyAllowed, type DeviceScope } from '../src/adapters/http/remote-policy.js';

const scope: DeviceScope = {
  current: () => true,
  session(id) {
    if (id === GLOBAL_ASSISTANT_SESSION_ID) return { kind: 'global' };
    if (id === 'work') return { kind: 'work' };
    if (id === 'run') return { kind: 'run', taskId: 'task', runId: 'r' };
    return null;
  },
};
const sha = 'a'.repeat(64), uuid = '9ce22541-99eb-40b8-bf10-723642e99e30';
const url = (path: string) => new URL(`/api/${path}`, 'http://example.org');
const allow = (method: string, path: string) => deviceRouteAllowed(method, url(path), scope);

test('设备允许的业务路由逐项核对方法、全路径和查询', () => {
  function matrix(methods: string, ...paths: string[]) {
    for (const path of paths) {
      for (const method of ['GET', 'PUT', 'POST', 'PATCH', 'DELETE', 'HEAD']) {
        assert.equal(allow(method, path), methods.split(' ').includes(method), `${method} ${path}`);
        assert.equal(allow(method, `${path}${path.includes('?') ? '&' : '?'}unknown=yes`), false);
      }
    }
  }
  matrix('GET', 'events?after=2&windowId=w', 'speech/status', 'daily?view=today&zone=UTC&offset=0&limit=50', 'daily/projects',
    `daily/images/${sha}`, 'daily/task-links?ids=a%2Cb', 'tasks?statuses=running,review&limit=5&humanOnly=false',
    'tasks/a?before=12', 'tasks/a/artifacts', 'artifacts/ver', 'inbox?view=cycle&status=pending', 'inbox/human%3Aa',
    'inbox/human%3Aa/artifact?child=c', 'sessions?workspace=all', 'assistant/model-selection/commands/c');
  matrix('POST', 'access/logout', 'speech/transcriptions', 'daily/preview', 'daily/images', 'daily/convert',
    'tasks/a/control', 'inbox/pull', 'inbox/human%3Aa/state', 'inbox/human%3Aa/decision', 'assistant/model-selection/model');
  matrix('GET POST', 'daily', 'device-push');
  matrix('GET PUT', 'assistant/project-association');
  for (const sessionId of [GLOBAL_ASSISTANT_SESSION_ID, 'work', 'run']) {
    const prefix = sessionId === GLOBAL_ASSISTANT_SESSION_ID ? 'assistant' : `sessions/${sessionId}`;
    const base = `sessions/${sessionId}`, writable = sessionId !== 'run';
    matrix('GET', `${prefix}/session?limit=10&before=a`, `${prefix}/tools?before=21`, `${prefix}/tools/call`,
      `${prefix}/events?after=0&until=2&limit=2`, `${base}/images/${sha}/content`);
    matrix(writable ? 'GET DELETE' : 'GET', `${base}/images/${sha}`);
    matrix(writable ? 'GET PUT' : '', `${prefix}/page-state`);
    matrix(writable ? 'GET' : '', `${prefix}/commands/c`, `${prefix}/authorizations`, `${prefix}/model-selection`);
    matrix(writable ? 'POST' : '', `${prefix}/turns`, `${prefix}/turns/current/cancel`, `${prefix}/authorizations/a/decision`, `${base}/images`);
    const files = `${base}/attachment-drafts/d/attachments`;
    matrix(writable ? 'GET' : '', files, `${files}/${uuid}/content`);
    matrix(writable ? 'PUT' : '', `${files}/${uuid}?name=test.txt`);
    matrix(writable ? 'DELETE' : '', `${files}/${uuid}`);
  }
});

test('拒绝别名、重复参数、越界游标、越权宿主及未列出的动作', () => {
  for (const path of ['sessions', 'sessions?workspace=all&archived=1', 'sessions?workspace=all&workspace=all',
    'sessions/global-coordinator/session', 'sessions/other/session', 'sessions//session', 'sessions/work/session/',
    'sessions/%77ork/session', 'sessions/work%2Fsession/session', 'sessions/work%252Fsession/session',
    'sessions/work/model-selection/model', 'sessions/work/project-association', 'sessions/work/files', 'sessions/work/git',
    'sessions/work/reset', 'sessions/work/archive', 'sessions/work/context/compact', 'sessions/work/move-to-project',
    'assistant/images', 'assistant/proposals', 'assistant/proposals/a/decision', 'assistant/model-selection/thinking',
    'assistant/session?limit=0', 'assistant/events?after=3&until=2', 'assistant/events?after=0', 'assistant/tools?before=-1',
    'assistant/commands/%ZZ', 'inbox/a%253Ab', 'inbox/a%2Fb', 'inbox/a/artifact?versionId=other', 'events?after=0&after=0',
    'tasks?limit=0', 'tasks?query=%ZZ', 'tasks?limit=1&%6cimit=2', 'tasks?__proto__=1', 'inbox?constructor=1', 'tasks/a?before=0', 'tasks/a/force-cancel', 'runs', 'task-requests/a/decision', 'task-attachment-drafts/a/attachments',
    'tasks/a/attachments', 'sessions/work/attachment-drafts/x/attachments/bad?name=test', 'daily/task-links?ids=a,,b',
    `daily/task-links?ids=${Array(101).fill('a').join(',')}`, 'daily/links', 'daily/page', 'daily/session', 'subagents', 'projects',
    'terminals', 'workspaces', 'model-settings', 'speech-settings', 'mobile/devices', 'access/login', 'authorization-grants']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal(allow(method, path), false, `${method} ${path}`);
  }
  assert.equal(deviceRouteStatus('GET', url('sessions/unreadable/session'), scope), 404);
  assert.equal(deviceRouteStatus('POST', url('sessions/run/turns'), scope), 403);
  assert.equal(deviceRouteStatus('GET', url('tasks'), { ...scope, current: () => false }), 401);
});

test('消息来源绑定路径，不接受跨会话引用、流式追加和本机上下文', () => {
  const body = { assistantSessionId: 'work', contextRefs: [], quote: { sourceKind: 'message', sourceSessionId: 'work' } };
  assert.equal(remoteBodyAllowed(body, 'work'), true);
  assert.equal(remoteBodyAllowed(body, GLOBAL_ASSISTANT_SESSION_ID), false);
  for (const extra of [{ quote: { sourceSessionId: 'other' } }, { quote: { sourceFile: {} } }, { agentId: 'a' }, { streamingBehavior: 'steer' },
    { streamingBehavior: 'followUp' }, { contextRefs: [{}] }, { view: {} }, { currentView: {} }]) {
    assert.equal(remoteBodyAllowed({ ...body, ...extra }, 'work'), false);
  }
});
