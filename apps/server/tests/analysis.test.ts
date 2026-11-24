import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AnalysisStore } from '../src/modules/analysis/analysis-store.js';
import { remoteRouteAllowed } from '../src/adapters/http/remote-policy.js';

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
import { AnalysisProjects, ANALYSIS_PROJECT_TOOLS, ANALYSIS_WEB_TOOLS } from '../src/modules/analysis/analysis-projects.js';
import { ControlledGitChannel } from '../src/application/controlled-git-channel.js';
import type { Project } from '@multivac/contracts';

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
    list: () => ({ resources: [], pinnedChars: 0, pinnedLimit: 0 }), read: () => { throw new Error('未登记'); },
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
