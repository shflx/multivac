import assert from 'node:assert/strict';
import test from 'node:test';
import type { Project, Workspace } from '@multivac/contracts';
import { MOUNT_DIRECTORY_NOTES, PROJECT_EXECUTION_NOTE, unmountDirectoryNotes } from '../src/features/projects/project-card-fields.js';
import { createProjectInput, directoryName, directoryPaths, displayPath, filePathLabel, mountPathError, projectsOf, sameDirectory } from '../src/features/projects/project-directories.js';

const project: Project = {
  projectId: 'p-1', name: '文档', defaultConstraints: '',
  directories: [
    { kind: 'managed', path: '/w/projects/文档' },
    { kind: 'mounted', path: '/code/docs' },
    { kind: 'mounted', path: '/code/site' },
  ],
  createdAt: '2026-09-28T08:00:00.000Z', updatedAt: '2026-09-28T08:00:00.000Z',
};

test('目录调整转为整体提交的路径列表：挂载排在最后，卸载主目录由下一个接替，设为主目录移到最前', () => {
  assert.deepEqual(directoryPaths(project, { mount: '  /code/notes ' }), ['/w/projects/文档', '/code/docs', '/code/site', '/code/notes']);
  assert.deepEqual(directoryPaths(project, { unmount: '/code/docs' }), ['/w/projects/文档', '/code/site']);
  assert.deepEqual(directoryPaths(project, { unmount: '/w/projects/文档' }), ['/code/docs', '/code/site']);
  assert.deepEqual(directoryPaths(project, { primary: '/code/site' }), ['/code/site', '/w/projects/文档', '/code/docs']);
});

test('新建项目的请求去掉首尾空白，目录为空时不带 directory（创建托管目录）；项目取自工作区列表', () => {
  assert.deepEqual(createProjectInput('  文档 ', '   '), { name: '文档' });
  assert.deepEqual(createProjectInput('文档', ' ~/code/docs '), { name: '文档', directory: '~/code/docs' });
  const workspaces: Workspace[] = [
    { workspaceId: 'p-1', name: '文档', project },
    { workspaceId: 'default', name: '默认工作区', project: null },
  ];
  assert.deepEqual(projectsOf(workspaces), [project]);
  assert.deepEqual(projectsOf(null), []);
});

test('挂载前就地核对：空路径与项目中已有的目录（忽略首尾空白与末尾斜杠）直接说明原因，其余交给服务端', () => {
  assert.equal(mountPathError(project, ''), '请输入要挂载的目录。');
  assert.equal(mountPathError(project, '   '), '请输入要挂载的目录。');
  assert.equal(mountPathError(project, '/code/docs'), '这个目录已经在项目里了。');
  assert.equal(mountPathError(project, ' /code/site/ '), '这个目录已经在项目里了。');
  assert.equal(mountPathError(project, '/code/docs-2'), '');
  assert.equal(mountPathError(project, '~/code/notes'), '');
});

test('挂载说明写明直接读写范围、命令边界和例外；卸载主目录说明接替与保留的访问', () => {
  assert.equal(PROJECT_EXECUTION_NOTE, '项目内的工作会话和新启动的任务可直接读写这个目录及其子目录，不再逐次确认；读写获准范围外的文件仍按原规则确认。');
  const notes = MOUNT_DIRECTORY_NOTES.join('');
  assert.match(notes, /已有会话也会生效，从下一次操作开始/);
  assert.match(notes, /目录不是隔离边界，命令仍可能访问目录外的文件/);
  assert.match(notes, /不适用于全局 Multivac、书伴、笔记助手和旧的隔离任务/);
  const unmount = unmountDirectoryNotes(true);
  assert.match(unmount[0]!, /下一个目录接替/);
  assert.deepEqual(unmount.slice(1), unmountDirectoryNotes(false));
  assert.match(unmount.join(''), /已有会话，以及你单独授权过的访问，不受影响/);
});

test('展示路径：主目录简写为 ~，目录名取最后一级', () => {
  assert.equal(displayPath('/Users/shuffle/code/docs'), '~/code/docs');
  assert.equal(displayPath('/home/shuffle'), '~');
  assert.equal(displayPath('/tmp/Users/shuffle/docs'), '/tmp/Users/shuffle/docs');
  assert.equal(directoryName('/code/docs/'), 'docs');
  assert.equal(directoryName('/'), '/');
});

test('服务端的盘符、中文目录与混用分隔符按 Windows 路径展示；POSIX 文件名保留大小写和反斜杠', () => {
  assert.equal(displayPath('C:\\Users\\小白\\My Code\\文档'), '~\\My Code\\文档');
  assert.equal(displayPath('D:/Projects/小白'), 'D:/Projects/小白');
  assert.equal(directoryName('D:\\My Code/文件夹\\'), '文件夹');
  assert.equal(directoryName('C:\\'), 'C:\\');
  assert.equal(directoryName('/code/sub\\file'), 'sub\\file');
  assert.equal(sameDirectory('D:\\My Code\\笔记\\', 'd:/my code/笔记'), true);
  assert.equal(sameDirectory('X:\\My Code', 'D:\\My Code'), false);
  assert.equal(sameDirectory('/Code', '/code'), false);
  assert.equal(sameDirectory('/code/sub\\file', '/code/sub/file'), false);
  assert.ok(mountPathError({ ...project, directories: [{ kind: 'mounted', path: 'D:\\文档' }] }, 'd:/文档/'));
});

test('文件提示保留根目录语义，按服务端盘符选择分隔符', () => {
  assert.equal(filePathLabel('/', 'src/index.ts'), '/src/index.ts');
  assert.equal(filePathLabel('/home/a\\b/', 'src/index.ts'), '/home/a\\b/src/index.ts');
  assert.equal(filePathLabel('D:\\', '资料/本地.txt'), 'D:\\资料\\本地.txt');
  assert.equal(filePathLabel('D:/项目/', '资料/本地.txt'), 'D:\\项目\\资料\\本地.txt');
  assert.equal(filePathLabel('D:\\', ''), 'D:\\');
});
