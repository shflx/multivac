import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssistantMessageView } from '@multivac/contracts';
import { messageFileReferences, MessageFileSources, type MessageFileSourceRepository } from '../src/application/message-file-sources.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

test('提取 Markdown 与行内代码来源，校验路径与定位，忽略代码块、图片和外部链接', () => {
  const text = '[源码](src/main.ts#L12-L20) [章节](docs/readme.md#阅读现场) [外部](https://example.com) [越界](../secret) [非法](notes.txt#L0) ![图片](image.txt) `notes.txt`\n\n```md\n[代码](fake.txt)\n```\n\n[索引][ref]\n\n[ref]: notes.txt';
  const references = messageFileReferences(text, '/workspace');
  assert.deepEqual(references.map((item) => item.path), ['src/main.ts', 'docs/readme.md', 'notes.txt', 'notes.txt']);
  assert.equal(references[0]?.line, 12); assert.equal(references[0]?.endLine, 20); assert.equal(references[1]?.section, '阅读现场');
  assert.deepEqual(messageFileReferences('[越界](file:///etc/passwd) [编码](%2e%2e/secret) [反斜线](a%5Cb) [非法行](a.txt#L20001)', '/workspace'), []);
});

test('来源在 SQLite 重开后保持当时根目录，旧历史不补造来源，重复投影不覆盖', () => {
  const directory = mkdtempSync(join(process.cwd(), '.test-file-sources-'));
  const database = join(directory, 'state.sqlite');
  let store = new SqliteAssistantStore(database);
  try {
    let sources = new MessageFileSources(store.messageFileSources);
    const message: AssistantMessageView = { id: 'msg', runtimeSessionId: 'pi', runtimeEntryId: 'entry', role: 'assistant', text: 'source.ts:2–4 和 `:8-9` [源码](source.ts#L2)', createdAt: new Date().toISOString() };
    sources.seed('session', [{ ...message, runtimeEntryId: 'legacy' }]);
    sources.capture('session', '/original', [message]);
    store.close(); store = new SqliteAssistantStore(database);
    sources = new MessageFileSources(store.messageFileSources);
    sources.seed('session', [message]); sources.capture('session', '/changed', [message]);
    const frozen = sources.project('session', message).fileReferences!;
    assert.equal(frozen[0]?.root, '/original');
    assert.deepEqual(frozen.map(({ line, endLine }) => [line, endLine]), [[2, 4], [8, 9], [2, undefined]]);
    assert.equal(new Set(frozen.map(({ startOffset }) => startOffset)).size, 3);
    assert.equal(sources.project('session', { ...message, runtimeEntryId: 'legacy' }).fileReferences, undefined);
    assert.equal(sources.project('other', message).fileReferences, undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('重复采集只处理新增消息，已有记录的历史不再逐条读取', () => {
  const rows = new Map<string, NonNullable<ReturnType<MessageFileSourceRepository['get']>>>();
  let reads = 0;
  const sources = new MessageFileSources({
    get: (sessionId, runtimeSessionId, entryId) => { reads += 1; return rows.get(`${sessionId}:${runtimeSessionId}:${entryId}`) ?? null; },
    putIfAbsent: (sessionId, runtimeSessionId, entryId, references) => {
      const key = `${sessionId}:${runtimeSessionId}:${entryId}`;
      if (!rows.has(key)) rows.set(key, references);
    },
  });
  const history: AssistantMessageView[] = Array.from({ length: 50 }, (_, index) => ({
    id: `msg-${index}`, runtimeSessionId: 'pi', runtimeEntryId: `entry-${index}`, role: 'assistant', text: '[源码](source.ts)', createdAt: new Date().toISOString(),
  }));
  sources.capture('session', '/workspace', history);
  assert.equal(reads, 50);
  const next: AssistantMessageView = { ...history[0]!, id: 'msg-next', runtimeEntryId: 'entry-next' };
  sources.capture('session', '/workspace', [...history, next]);
  assert.equal(reads, 51);
  assert.equal(sources.project('session', next).fileReferences?.[0]?.path, 'source.ts');
});

test('采集行内命令参数时优先完整普通文件，不把不明确的路径拆到同名后缀', () => {
  const root = mkdtempSync(join(process.cwd(), '.test-file-sources-inline-'));
  const store = new SqliteAssistantStore(join(root, 'state.sqlite'));
  try {
    for (const dir of ['src', '目录', '.hidden/中文 目录', '中文 目录', 'scripts/run.sh 目录']) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'a.ts'), '');
    }
    writeFileSync(join(root, 'scripts/run.sh'), '');
    const sources = new MessageFileSources(store.messageFileSources, { onlyExistingFiles: true });
    const text = [
      './scripts/run.sh src/a.ts', '/usr/bin/node src/a.ts:3', './scripts/run.sh 目录/a.ts',
      `${root}/.hidden/中文 目录/a.ts:3-5`, './中文 目录/a.ts', './缺失 目录/a.ts', '/outside/中文 目录/a.ts',
    ].map(value => '`' + value + '`').join(' 和 ');
    const message: AssistantMessageView = {
      id: 'msg', runtimeSessionId: 'pi', runtimeEntryId: 'entry', role: 'assistant', text, createdAt: new Date().toISOString(),
    };
    sources.capture('session', root, [message]);
    const refs = sources.project('session', message).fileReferences ?? [];
    assert.deepEqual(refs.map(r => [r.path, r.line, r.endLine]), [
      ['scripts/run.sh', undefined, undefined], ['src/a.ts', undefined, undefined], ['src/a.ts', 3, undefined],
      ['scripts/run.sh 目录/a.ts', undefined, undefined], ['.hidden/中文 目录/a.ts', 3, 5], ['中文 目录/a.ts', undefined, undefined],
    ]);
    for (const ref of refs) assert.equal(text.slice(ref.startOffset, ref.endOffset), ref.href);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('启用真实文件校验时仅保留工作目录内的普通文件，目录与不存在路径按普通文字处理', () => {
  const root = mkdtempSync(join(process.cwd(), '.test-file-sources-real-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.ts'), 'export const ok = true;\n');
    const rows = new Map<string, NonNullable<ReturnType<MessageFileSourceRepository['get']>>>();
    const sources = new MessageFileSources({
      get: (sessionId, runtimeSessionId, entryId) => rows.get(`${sessionId}:${runtimeSessionId}:${entryId}`) ?? null,
      putIfAbsent: (sessionId, runtimeSessionId, entryId, references) => {
        const key = `${sessionId}:${runtimeSessionId}:${entryId}`;
        if (!rows.has(key)) rows.set(key, references);
      },
    }, { onlyExistingFiles: true });
    const message: AssistantMessageView = {
      id: 'msg',
      runtimeSessionId: 'pi',
      runtimeEntryId: 'entry',
      role: 'assistant',
      text: '对比 Quartz/PowerJob，检查 src/app.ts 和 [目录](src) 以及 missing/file.ts。',
      createdAt: new Date().toISOString(),
    };
    sources.capture('session', root, [message]);
    const refs = sources.project('session', message).fileReferences ?? [];
    assert.deepEqual(refs.map(ref => ref.path), ['src/app.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('行内文件名中的英文标点不绑定同名后缀，分号也不截取已有前缀', () => {
  const root = mkdtempSync(join(process.cwd(), '.test-file-sources-punctuation-'));
  const store = new SqliteAssistantStore(join(root, 'state.sqlite'));
  try {
    for (const name of ['hello,world.ts', 'hello;world.ts', 'world.ts', 'hello']) writeFileSync(join(root, name), '');
    const sources = new MessageFileSources(store.messageFileSources, { onlyExistingFiles: true });
    const message: AssistantMessageView = {
      id: 'msg', runtimeSessionId: 'pi', runtimeEntryId: 'entry', role: 'assistant', createdAt: new Date().toISOString(),
      text: `\`${root}/hello,world.ts\` 和 \`${root}/hello;world.ts\``,
    };
    sources.capture('session', root, [message]);
    const refs = sources.project('session', message).fileReferences ?? [];
    assert.deepEqual(refs.map(r => [r.path, r.startOffset]), [['hello', 1]]);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('采集时区分行尾完整的无扩展名文件和断开的文件名', async t => {
  const root = mkdtempSync(join(process.cwd(), '.test-file-sources-newline-'));
  const store = new SqliteAssistantStore(join(root, 'state.sqlite'));
  try {
    mkdirSync(join(root, 'src/components'), { recursive: true });
    symlinkSync('src', join(root, 'alias'));
    mkdirSync(join(root, 'my src'));
    for (const name of ['src/Makefile', 'src/b.ts', 'src/long.ts', 'a.ts', 'b.ts', 'ng.ts']) writeFileSync(join(root, name), '');
    const sources = new MessageFileSources(store.messageFileSources, { onlyExistingFiles: true });
    const absolute = join(root, 'src/Makefile');
    for (const [name, text, expected] of [
      ...['https://e.com/x/', 'and/or', '读/写', '2026/12/27', 'e.com/x/', 'git@e.com:u/r', 'alias/',
        '命令 /compact', '路由 /api/users', '程序 /usr/local/bin', '../x',
        `目录 ${root}/src`, '目录 src/components'].map(tail => [tail, `${tail}\nb.ts:3`, ['b.ts:3']] as const),
      ...['src/\nb.ts', 'src/lo\nng.ts', 'src/b.ts:\n3', 'src/b.ts:1-\n3', 'my%20src/lo\nng.ts'].flatMap(part => {
        const uri = `file://${root}/${part}`;
        return [uri, `\`${uri}\``].map(value => [value, `a.ts:1 然后 ${value} 和 \`:4\``, ['a.ts:1']] as const);
      }),
      ['混合大小写协议', `a.ts:1 FiLe://${root}/src/\nb.ts 和 \`:4\``, ['a.ts:1']],
      ['完整目录 URI', `file://${root}/src\nb.ts:3`, ['b.ts:3']],
      ['编码目录 URI', `file://${root}/my%20src\nb.ts:3`, ['b.ts:3']],
      ['根外路径仍阻断省略行号', 'a.ts:1 然后 /compact\n和 `:5`', ['a.ts:1']],
      ...['src/', 'src/lo', './src/lo', './missing/', '../missing/', '/outside/proj/src/', `${root}/src/`].map(tail =>
        [tail, `a.ts:1 然后 ${tail}\nb.ts:3 和 \`:5\``, ['a.ts:1']] as const),
      ['相对路径', '修改 src/Makefile\n和 b.ts:3', ['src/Makefile', 'b.ts:3']],
      ['绝对路径', `修改 ${absolute}\n和 b.ts:3`, [absolute, 'b.ts:3']],
      ['逐行列出', `${absolute}\nb.ts:3`, [absolute, 'b.ts:3']],
      ['多个文件不继承行号', 'a.ts:1 然后 src/Makefile\n和 `:5`', ['a.ts:1', 'src/Makefile']],
      ['断开的文件名阻断行号', `a.ts:1 然后 ${root}/src/lo\nng.ts 和 \`:5\``, ['a.ts:1']],
    ] as const) {
      await t.test(name, () => {
        const message: AssistantMessageView = {
          id: name, runtimeSessionId: 'pi', runtimeEntryId: name, role: 'assistant', text, createdAt: new Date().toISOString(),
        };
        sources.capture('session', root, [message]);
        assert.deepEqual(sources.project('session', message).fileReferences?.map(ref => ref.href), expected);
      });
    }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
