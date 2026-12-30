import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { NativeTaskTools } from '../src/runtime/executors/native-task-tools.js';

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' };

test('Windows 旧任务在单个租约内写入两层新目录，独立读取且拒绝越界', windows, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mv-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  await mkdir(work);
  const phases: string[] = [];
  const tools = await NativeTaskTools.create(work, [], phase => { phases.push(phase); return 1024 * 1024; });
  t.after(() => tools.dispose());
  const definitions = tools.definitions();
  const write = definitions.find(tool => tool.name === 'write')!;
  const read = definitions.find(tool => tool.name === 'read')!;
  const context = {} as ExtensionToolContext;
  const path = '一级/二级/result.txt', content = 'nested-output';
  await write.execute('write', { path, content }, undefined, undefined, context);
  assert.deepEqual(phases, ['starting', 'settled']);
  assert.equal(await readFile(join(work, path), 'utf8'), content);
  const result = await read.execute('read', { path }, undefined, undefined, context);
  assert.ok(result.content.some(item => item.type === 'text' && item.text.includes(content)));
  await assert.rejects(write.execute('escape', { path: '../outside/result.txt', content }, undefined, undefined, context));
  await assert.rejects(readdir(join(root, 'outside')), { code: 'ENOENT' });
  assert.equal(tools.processesStopped, true);
});

// 用真实副本进度触发取消，避免以磁盘速度或短超时猜测当前阶段。探针不启动 Git。
test('Windows Git 副本在遍历、单文件复制和摘要计算中可取消且清理临时目录', windows, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mv-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL('../native/windows/', import.meta.url));
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const probe = join(root, 'Probe.cs'), exe = join(root, 'Probe.exe');
  await writeFile(probe, `
using System;
using System.IO;
using System.Collections.Generic;
using Multivac.Host;
class Probe {
    static void Main(string[] args) {
        string root = args[0], program = Path.Combine(root, "git.exe");
        File.WriteAllText(program, "unused");
        foreach (string phase in new [] { "tree", "copy", "digest" }) {
            string source = Directory.CreateDirectory(Path.Combine(root, phase)).FullName;
            const int size = 4 * 1024 * 1024;
            if (phase == "tree") {
                for (int i = 0; i < 256; i++) File.WriteAllText(Path.Combine(source, i.ToString()), "small");
            } else File.WriteAllBytes(Path.Combine(source, "object"), new byte[size]);
            var request = new Request { program = program, commonDirectory = source, gitDirectory = source,
                branch = "refs/heads/main", args = new string[0], env = new Dictionary<string,string>() };
            WorkingCopy copy = null;
            string scratch = null;
            int blockChecks = 0;
            Func<bool> cancel = delegate {
                if (copy.DirectoryName == null) return false;
                scratch = Path.GetDirectoryName(copy.DirectoryName);
                string git = Path.Combine(scratch, "git");
                if (!Directory.Exists(git)) return false;
                if (phase == "tree") {
                    int count = Directory.GetFiles(git).Length;
                    return count >= 8 && count < 256;
                }
                var file = new FileInfo(Path.Combine(git, "object"));
                if (!file.Exists) return false;
                // 写副本时文件独占，计算摘要时允许读共享。不依赖 NTFS 何时刷新长度。
                bool writing = false;
                try { using (File.OpenRead(file.FullName)) { } }
                catch (IOException e) {
                    if ((e.HResult & 0xffff) != 32) throw;
                    writing = true;
                }
                return writing == (phase == "copy") && ++blockChecks >= 8;
            };
            using (var app = new Container())
            using (copy = new WorkingCopy(request, app, cancel)) {
                try { copy.Prepare(); throw new Exception(phase); }
                catch (OperationCanceledException) { }
            }
            if (scratch == null || Directory.Exists(scratch)) throw new Exception("cleanup");
        }
    }
}`);
  const files = (await readdir(source)).filter(name => name.endsWith('.cs')).map(name => join(source, name));
  execFileSync(compiler, ['/nologo', '/platform:x64', '/codepage:65001', '/r:System.Web.Extensions.dll',
    '/main:Probe', `/out:${exe}`, probe, ...files]);
  execFileSync(exe, [root], { timeout: 60_000 });
});
