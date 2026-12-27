import { strict as assert } from 'node:assert';
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Task } from '@multivac/contracts';
import { TaskWorkingDirectories } from '../src/application/task-working-directories.js';

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), 'multivac-快照 test-'));
  const source = join(parent, '文档 A'), work = join(parent, '任务');
  await mkdir(source);
  const task = { projectId: 'p', taskId: 't', title: '测试' } as Task;
  const directories = new TaskWorkingDirectories(work, () => ({ directories: [{ path: source }] } as Project));
  const controller = new AbortController();
  return { source, work, task, controller, directories, close: () => rm(parent, { recursive: true, force: true }) };
}

test('快照先持久化意图，回调失败、取消或硬链接不创建执行目录', async t => {
  const f = await fixture(); t.after(f.close);
  await writeFile(join(f.source, '资料'), '原件');
  const prepare = (record: () => void) => f.directories.prepare(f.task, 'r', f.controller.signal, record);
  await assert.rejects(prepare(() => { throw new Error('保存失败'); }), /保存失败/);
  assert.equal(existsSync(f.work), false);
  await link(join(f.source, '资料'), join(f.source, '镜像'));
  await assert.rejects(prepare(() => assert.fail()), /硬链接|快照文件身份/);
  await rm(join(f.source, '镜像'));
  await assert.rejects(prepare(() => f.controller.abort()), { name: 'AbortError' });
  assert.equal(existsSync(f.work), false);
});

test('快照在写入前重新核对文件身份，拒绝清单外内容，正常复制保留中文和多块字节', async t => {
  const f = await fixture(); t.after(f.close);
  const file = join(f.source, '资料.txt');
  await writeFile(file, '原件');
  await assert.rejects(f.directories.prepare(f.task, 'r', f.controller.signal, () => writeFileSync(file, '被替换的文件')), /发生变化/);
  const content = '中文内容\n'.repeat(32768);
  await writeFile(file, content);
  const result = await f.directories.prepare(f.task, 'r2', f.controller.signal, intent => {
    assert.equal(intent.branch, null);
    assert.equal(intent.baseline, null);
    assert.equal(existsSync(intent.directory.path), false);
  });
  const copy = join(result.directory.path, '资料.txt');
  assert.equal(await readFile(copy, 'utf8'), content);
  await writeFile(copy, 'changed');
  assert.equal(await readFile(file, 'utf8'), content);
});

test('损坏的 Git 元数据不会把项目当作非 Git 目录复制', async t => {
  const f = await fixture(); t.after(f.close);
  await writeFile(join(f.source, '.git'), 'not a git directory');
  await assert.rejects(f.directories.prepare(f.task, 'r', f.controller.signal, () => assert.fail()), /Git/);
  assert.equal(existsSync(f.work), false);
});
