import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ANALYSIS_TOOL_NAMES, parseAnalysisEvidence, type Project } from '@multivac/contracts';
import { analysisSessionPolicy } from '../src/application/session-policies.js';
import { ControlledGitChannel } from '../src/application/controlled-git-channel.js';
import { WebAccessService } from '../src/application/web-access-service.js';
import { PiCoordinatorAdapter } from '../src/runtime/executors/pi-coordinator-adapter.js';
import { AnalysisStore } from '../src/modules/analysis/analysis-store.js';
import { AnalysisProjects } from '../src/modules/analysis/analysis-projects.js';
import { AnalysisSources } from '../src/modules/analysis/analysis-sources.js';
import { AnalysisNotes } from '../src/modules/analysis/analysis-notes.js';
import { AnalysisConversation } from '../src/modules/analysis/analysis-conversation.js';
import { AnalysisReadTrace } from '../src/modules/analysis/analysis-tools.js';
import { configureScriptedModel, startScriptedModel } from './fixtures/scripted-model.js';
import { textPdf } from './fixtures/binary-books.js';

test('真实 Pi 使用分析本工具读取 PDF 与两个项目，依据只来自本轮读取', { skip: process.platform !== 'darwin', timeout: 45_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), '.analysis-pi-test-')));
  const store = new AnalysisStore(join(root, 'analysis'));
  const channel = new ControlledGitChannel([store.root]);
  const agentDir = join(root, 'pi-agent');
  const adapter = new PiCoordinatorAdapter({ agentDir, sessionDir: join(root, 'default-sessions') });
  const model = await startScriptedModel();
  const web = new WebAccessService(async () => { throw new Error('网页关闭'); }, { lease: () => 512_000, remainingMillis: () => 30_000 });
  const rows = new Map<string, Project>();
  const projects = new AnalysisProjects(store, { getProject: id => rows.get(id)!, listProjects: () => ({ projects: [...rows.values()] }) }, {
    list: () => ({ resources: [], pinnedChars: 0, pinnedLimit: 0 }), readBytes: () => { throw new Error('无二进制资料'); }, read: () => { throw new Error('无项目资料'); },
  }, channel, [store.root]);
  const sources = new AnalysisSources(store, projects, web);
  const notes = new AnalysisNotes(store, () => { throw new Error('本测试无笔记库写入'); });
  const conversation = new AnalysisConversation({ store, projects, sources, notes, adapter, web, webEnabled: async () => false, models: async () => [],
    config: async () => analysisSessionPolicy({ systemPrompt: '', authorizedContext: [],
      model: { source: 'base', provider: 'local-scripted', modelId: 'scripted', thinkingLevel: 'off' },
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 }, compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 2_000 },
    }),
  });
  try {
    await configureScriptedModel(agentDir, model.endpoint);
    const sha = new Map<string, string>();
    for (const id of ['alpha', 'beta']) {
      const directory = join(root, id);
      mkdirSync(directory);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
      git('init', '--quiet');
      writeFileSync(join(directory, 'entry.txt'), `Overview\n${id} reference\n`);
      git('add', 'entry.txt');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Fixture');
      sha.set(id, git('rev-parse', 'HEAD'));
      rows.set(id, { projectId: id, name: id, directories: [{ kind: 'mounted', path: directory }] } as Project);
    }
    const book = store.create('集成');
    projects.link(book.id, ['alpha', 'beta']);
    const source = (await sources.add(book.id, { kind: 'upload', name: '文档.pdf', data: textPdf(['Overview', 'Requirement evidence']).toString('base64') }, new AbortController().signal)).sources[0]!;
    model.script(
      { toolCalls: [{ name: 'read_source', arguments: { sourceId: source.id, page: 2 } }] },
      { toolCalls: [{ name: 'read_git', arguments: { projectId: 'alpha', root: join(root, 'alpha'), operation: 'file', path: 'entry.txt', offset: 1, limit: 1 } }] },
      { toolCalls: [{ name: 'read_git', arguments: { projectId: 'beta', root: join(root, 'beta'), operation: 'file', path: 'entry.txt', offset: 1, limit: 1 } }] },
      { text: '需求依据 [[ref:1]]。实现推断 [[ref:2:2]]，对照 [[ref:3:2]]。' },
    );
    conversation.start(book.id, { id: randomUUID(), question: '对照需求和代码' });
    while (conversation.get(book.id).turns.at(-1)?.status === 'running') await new Promise(resolve => setTimeout(resolve, 50));
    const [turn] = conversation.get(book.id).turns;
    assert.equal(turn?.status, 'completed', turn?.reason);
    assert.equal(turn.reads.length, 3);
    const evidence = [...turn.answer!.matchAll(/\]\((#analysis-evidence\/[^ ]+)/gu)].map(([, href]) => parseAnalysisEvidence(href!));
    assert.deepEqual(evidence[0], { kind: 'source', sourceId: source.id, name: '文档.pdf', page: 2 });
    assert.deepEqual(evidence.slice(1), ['alpha', 'beta'].map(projectId => ({ kind: 'code', projectId, path: join(root, projectId, 'entry.txt'), line: 2, sha: sha.get(projectId) })));
    for (const request of model.takeRequests()) {
      assert.deepEqual(request.tools, ANALYSIS_TOOL_NAMES.filter(name => !name.startsWith('web_')));
      assert.ok(request.userTexts.every(text => !text.includes('Requirement evidence')));
    }
    assert.deepEqual(store.get(book.id).notes, []);
    model.script({ text: '无法从本轮资料确认。' });
    conversation.start(book.id, { id: randomUUID(), question: '继续核对' });
    while (conversation.get(book.id).turns.at(-1)?.status === 'running') await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(conversation.get(book.id).turns.at(-1)?.status, 'completed', conversation.get(book.id).turns.at(-1)?.reason);
    assert.ok(model.takeRequests()[0]?.userTexts.some(text => text.includes('对照需求和代码')));
  } finally {
    await conversation.close();
    await channel.dispose();
    await web.close();
    adapter.dispose();
    await model.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('依据渲染拒绝未读行、未知编号和模型伪造的链接', () => {
  const trace = new AnalysisReadTrace();
  trace.reference('entry.txt', { kind: 'code', projectId: 'alpha', path: 'entry.txt', line: 2, sha: 'a'.repeat(40) }, 4);
  assert.throws(() => trace.render('[[ref:1:5]]'), /未读取的代码行/u);
  assert.throws(() => trace.render('[[ref:1:2-5]]'), /未读取的代码行/u);
  assert.throws(() => trace.render('[[ref:2]]'), /本轮未读取/u);
  assert.throws(() => trace.render('[链接](&#35;analysis-evidence/example)'), /非本轮生成/u);
  assert.match(trace.render('推断 [[ref:1:3]]'), /entry.txt:3/u);
  assert.match(trace.render('整文件 [[ref:1]]'), /entry.txt:2/u);
  assert.match(trace.render('行范围 [[ref:1:2-4]]'), /entry.txt:2/u);
});

test('同目录并发 read_git 依次排队完成，不触发互斥报错', { skip: process.platform !== 'darwin', timeout: 20_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), '.analysis-git-queue-')));
  const store = new AnalysisStore(join(root, 'analysis'));
  const channel = new ControlledGitChannel([store.root]);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'b.txt'), 'beta\n');
  writeFileSync(join(repo, 'c.txt'), 'gamma\n');
  git('add', 'a.txt', 'b.txt', 'c.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Fixture');
  const project = { projectId: 'repo', name: 'repo', directories: [{ kind: 'mounted', path: repo }] } as Project;
  const projects = new AnalysisProjects(store, { getProject: () => project, listProjects: () => ({ projects: [project] }) }, {
    list: () => ({ resources: [], pinnedChars: 0, pinnedLimit: 0 }), readBytes: () => { throw new Error('无二进制资料'); }, read: () => { throw new Error('无项目资料'); },
  }, channel, [store.root]);
  try {
    const book = store.create('并发队列');
    projects.link(book.id, ['repo']);
    const signal = new AbortController().signal;
    const results = await Promise.all(['a.txt', 'b.txt', 'c.txt'].map(path => projects.git(book.id, 'repo', repo, { operation: 'file', path, offset: 0, limit: 10 }, signal)));
    assert.deepEqual(results.map(raw => (JSON.parse(raw) as { content: string }).content.trim()), ['alpha', 'beta', 'gamma']);
  } finally {
    await channel.dispose();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
