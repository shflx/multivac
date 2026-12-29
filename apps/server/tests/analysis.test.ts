import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AnalysisStore } from '../src/modules/analysis/analysis-store.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';

test('分析本重开后保留独立身份，删除时级联移除子记录和上传文件', () => {
  const root = mkdtempSync(join(process.cwd(), '.analysis-test-'));
  let store = new AnalysisStore(root);
  try {
    const first = store.create('原名');
    const second = store.create('第二本');
    const files = store.files(first.id);
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'upload'), '资料');
    store.db.prepare('INSERT INTO project_link VALUES(?,?,?)').run(first.id, 'project', 0);
    store.db.prepare('INSERT INTO note VALUES(?,?,0,?,1,?)').run('note', first.id, '标题', '[]');
    store.db.prepare('INSERT INTO source VALUES(?,?,?)').run('source', first.id, JSON.stringify({ id: 'source', kind: 'text', name: '资料', checked: true, pageCount: 1 }));
    store.rename(first.id, '新名');
    store.close();
    store = new AnalysisStore(root);
    assert.equal(store.get(first.id).name, '新名');
    assert.equal(store.get(first.id).conversationId, first.conversationId);
    assert.notEqual(store.get(second.id).conversationId, first.conversationId);
    store.remove(first.id);
    assert.equal(existsSync(files), false);
    assert.deepEqual(store.list().map(book => book.id), [second.id]);
    for (const table of ['source', 'project_link', 'note', 'conversation']) {
      assert.equal(store.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE notebook_id=?`).get(first.id)?.count, 0);
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('分析本接口不在远程白名单', () => {
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    for (const path of ['/api/analysis', '/api/analysis/example', '/api/analysis/example/sources']) {
      assert.equal(remoteRouteAllowed(method, path), false);
    }
  }
});

import { realpathSync, symlinkSync } from 'node:fs';
import { AnalysisProjects } from '../src/modules/analysis/analysis-projects.js';
import { ControlledGitChannel } from '../src/application/controlled-git-channel.js';
import { ANALYSIS_PROJECT_TOOLS, ANALYSIS_WEB_TOOLS, type Project } from '@multivac/contracts';

test('分析项目只读工具核对关联、真实路径与卸载', () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), '.analysis-project-test-')));
  const projectRoot = join(root, 'mounted');
  const other = join(root, 'other');
  mkdirSync(projectRoot);
  mkdirSync(other);
  writeFileSync(join(projectRoot, 'a.txt'), '一\n二');
  writeFileSync(join(other, 'b.txt'), '三');
  symlinkSync(join(other, 'b.txt'), join(projectRoot, 'link.txt'));
  const store = new AnalysisStore(join(root, 'data'));
  const projects = new Map([
    ['a', { projectId: 'a', name: 'A', directories: [{ kind: 'mounted', path: projectRoot }] } as Project],
    ['b', { projectId: 'b', name: 'B', directories: [{ kind: 'mounted', path: other }] } as Project],
  ]);
  const service = new AnalysisProjects(store, { getProject: id => projects.get(id)!, listProjects: () => ({ projects: [...projects.values()] }) }, {
    list: () => ({ resources: [], pinnedChars: 0, pinnedLimit: 0 }), readBytes: () => { throw new Error('无二进制资料'); }, read: () => { throw new Error('未登记'); },
  }, new ControlledGitChannel(), [store.root]);
  try {
    const book = store.create('边界');
    service.link(book.id, ['a']);
    assert.throws(() => service.readFile(book.id, 'b', other, 'b.txt', 0, 2), /未关联/u);
    service.link(book.id, ['b', 'a']);
    assert.deepEqual(store.projects(book.id), ['b', 'a']);
    assert.equal(service.readFile(book.id, 'a', projectRoot, 'a.txt', 1, 1).content, '二');
    assert.equal(service.readFile(book.id, 'b', other, 'b.txt', 0, 1).content, '三');
    assert.throws(() => service.readFile(book.id, 'a', projectRoot, '../other/b.txt', 0, 1), /安全相对路径/u);
    assert.throws(() => service.readFile(book.id, 'a', projectRoot, 'link.txt', 0, 1), /符号链接/u);
    projects.get('a')!.directories = [];
    assert.throws(() => service.readFile(book.id, 'a', projectRoot, 'a.txt', 0, 1), /未挂载/u);
    assert.deepEqual([...ANALYSIS_PROJECT_TOOLS, ...ANALYSIS_WEB_TOOLS], ['read_file', 'list_directory', 'search_files', 'read_git', 'read_project_resource', 'web_search', 'web_fetch']);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

import { AnalysisSources } from '../src/modules/analysis/analysis-sources.js';
import { textPdf } from './fixtures/binary-books.js';

test('资料保存 PDF 页码、空页、勾选和独立网页快照', async () => {
  const root = mkdtempSync(join(process.cwd(), '.analysis-source-test-'));
  const store = new AnalysisStore(root);
  const projects = new AnalysisProjects(store, { listProjects: () => ({ projects: [] }), getProject: () => { throw new Error(); } }, {
    list: () => ({ resources: [], pinnedChars: 0, pinnedLimit: 0 }), readBytes: () => { throw new Error('无二进制资料'); }, read: () => { throw new Error(); },
  }, new ControlledGitChannel(), []);
  let content = '快照 v1';
  const sources = new AnalysisSources(store, projects, { fetch: async () => JSON.stringify({ url: 'https://example.com', title: '网页', content }) });
  const signal = new AbortController().signal;
  try {
    const book = store.create('资料');
    const pages = Array.from({ length: 12 }, (_, index) => index === 3 || index === 4 ? '' : `Page ${index + 1}`);
    const pdf = (await sources.add(book.id, { kind: 'upload', name: 'book.pdf', data: textPdf(pages).toString('base64') }, signal)).sources[0]!;
    assert.equal(pdf.description, '12 页 · 已提取文字');
    assert.deepEqual(pdf.emptyPages, [4, 5]);
    assert.match((await sources.read(book.id, pdf.id, 12)).text, /Page 12/u);
    assert.equal(pdf.checked, true);
    sources.update(book.id, pdf.id, { checked: false });
    assert.equal(store.get(book.id).sources[0]?.checked, false);
    await assert.rejects(sources.read(book.id, pdf.id, 1, true), /取消勾选/u);
    const page = (await sources.add(book.id, { kind: 'web', url: 'https://example.com' }, signal)).sources[1]!;
    content = '网页 v2';
    assert.equal((await sources.read(book.id, page.id, 1)).text, '快照 v1');
    const pasted = (await sources.add(book.id, { kind: 'paste', name: '文本', text: '  保留\n\n' }, signal)).sources[2]!;
    assert.equal((await sources.read(book.id, pasted.id, 1)).text, '  保留\n\n');
    await assert.rejects(sources.add(book.id, { kind: 'upload', name: 'book.docx', data: 'eA==' }, signal), /只支持/u);
    sources.remove(book.id, pdf.id);
    assert.equal(existsSync(join(store.files(book.id), pdf.id)), false);
    assert.throws(() => sources.get(book.id, pdf.id), /不存在/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

import { randomUUID } from 'node:crypto';
import { analysisEvidenceHref, type Note } from '@multivac/contracts';
import { AnalysisNotes } from '../src/modules/analysis/analysis-notes.js';

test('分析笔记各自排序和版本化，导出后只留下依据文字', () => {
  const root = mkdtempSync(join(process.cwd(), '.analysis-notes-test-'));
  const store = new AnalysisStore(root);
  const library = new Map<string, Note>();
  const notes = new AnalysisNotes(store, input => {
    const note = { id: input.id, title: input.title, body: input.body, revision: 1, createdAt: '', updatedAt: '' };
    library.set(note.id, note);
    return note;
  });
  try {
    const book = store.create('结论');
    const first = notes.create(book.id, { title: '结果' });
    const second = notes.create(book.id, {});
    const third = notes.create(book.id, {});
    assert.deepEqual(notes.sort(book.id, [second.id, third.id, first.id]).notes.map(note => note.id), [second.id, third.id, first.id]);
    const href = analysisEvidenceHref({ kind: 'source', sourceId: 'doc', page: 3, name: '需求 v1.2' });
    const sha = 'a'.repeat(40);
    const code = analysisEvidenceHref({ kind: 'code', projectId: 'project', path: 'lib/main.ts', line: 2, sha });
    const input = { commandId: randomUUID(), expectedRevision: 1, title: '重命名', body: `依据 [材料](${href}) 和 [代码](${code})` };
    assert.equal(notes.update(book.id, first.id, input).revision, 2);
    assert.equal(notes.update(book.id, first.id, input).revision, 2);
    assert.throws(() => notes.update(book.id, first.id, { ...input, commandId: randomUUID() }), /已有新版本/u);
    assert.deepEqual(notes.versions(book.id, first.id).versions.map(note => note.revision), [2, 1]);
    const exported = notes.export(book.id, first.id, { commandId: randomUUID(), exportId: randomUUID(), revision: 2 });
    assert.equal(exported.body, `依据 需求 v1.2 · p3 和 lib/main.ts:2 @ ${sha}`);
    const old = notes.get(book.id, first.id, 1);
    assert.equal(notes.update(book.id, first.id, { commandId: randomUUID(), expectedRevision: 2, title: old.title, body: old.body }).revision, 3);
    store.remove(book.id);
    assert.equal(library.get(exported.id)?.body, exported.body);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
