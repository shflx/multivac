import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageFileReferences } from '../src/application/message-file-sources.js';

test('正文、行内代码和 Markdown 支持两种范围分隔符，并按消息位置区分重复显示文字', () => {
  const text = 'src/path.ts:24–27 与 `:205–218`，src/path.ts:42-48。\n\n[源码](a.ts:3-6) [源码](b.ts#L12-L20) [章节](docs/a.md#章节)';
  const refs = messageFileReferences(text, '/workspace');
  assert.deepEqual(refs.map(({ path, line, endLine, section }) => [path, line, endLine, section]), [
    ['src/path.ts', 24, 27, undefined], ['src/path.ts', 205, 218, undefined], ['src/path.ts', 42, 48, undefined],
    ['a.ts', 3, 6, undefined], ['b.ts', 12, 20, undefined], ['docs/a.md', undefined, undefined, '章节'],
  ]);
  assert.deepEqual(refs.map(r => text.slice(r.startOffset, r.endOffset)), ['src/path.ts:24–27', ':205–218', 'src/path.ts:42-48', '[源码](a.ts:3-6)', '[源码](b.ts#L12-L20)', '[章节](docs/a.md#章节)']);
});

test('省略路径只继承局部唯一的明确前置文件，段落与列表项互相隔离', () => {
  const text = ':1–2\n\na.ts 和 :3–4\n\n:5–6\n\n- b.ts 和 `:7-8`\n- :9–10\n\na.ts 和 b.ts 和 :11–12\n\n[a](a.ts) 和 `:13–14`\n\n- c.ts\n\n  同一列表项 :15–16\n\n- :17–18';
  const refs = messageFileReferences(text, '/workspace');
  assert.deepEqual(refs.filter(r => r.line).map(r => [r.path, r.line, r.endLine]), [['a.ts', 3, 4], ['b.ts', 7, 8], ['a.ts', 13, 14], ['c.ts', 15, 16]]);
});

test('URL、时间、代码块、非法范围与越界路径不生成可操作引用', () => {
  for (const text of [
    'https://example.com/a.ts:12–20 www.example.com/a.ts mailto:a.ts 12:30 :205–218 1.5',
    '```ts\na.ts:12–20\n```',
    'a.ts:0 a.ts:4-2 a.ts:20001 a.ts:2-20001 a.ts:2–0 a.ts:99999999999999999 a.ts:1.5 a.ts:2-3.5',
    '../a.ts:4 /etc/a.ts:2 [越界](%2e%2e/a.ts:2) [非法](a.ts#L0) [非法](a.ts:4–2)',
  ]) assert.deepEqual(messageFileReferences(text, '/workspace'), [], text);
  for (const text of ['a.ts ../b.ts :12', 'a.ts [非法](b.ts:0) :12', '# a.ts\n\n# :12']) assert.deepEqual(messageFileReferences(text, '/workspace').filter(r => r.line), []);
});

test('相同 href 保留独立区间，图片来源与章节不改为正文引用', () => {
  const text = '[相同](a.ts:12) [相同](a.ts:12) ![a.ts:9](image.png)';
  const refs = messageFileReferences(text, '/workspace', true);
  assert.equal(refs.length, 3);
  assert.notEqual(refs[0]?.startOffset, refs[1]?.startOffset);
  assert.equal(refs[2]?.kind, 'image');
  assert.equal(refs[2]?.line, undefined);
});

test('含空格的明确行内路径按整体冻结，越界和真实断行不取后缀', () => {
  const text = '`/workspace/.hidden/中文 目录/a.ts:3-5` 和 `./中文 目录/a.ts`';
  const refs = messageFileReferences(text, '/workspace');
  assert.deepEqual(refs.map(r => [r.path, r.line, r.endLine]), [
    ['.hidden/中文 目录/a.ts', 3, 5], ['中文 目录/a.ts', undefined, undefined],
  ]);
  for (const ref of refs) assert.equal(text.slice(ref.startOffset, ref.endOffset), ref.href);
  for (const ambiguous of ['`/outside/中文 目录/a.ts`', '`/workspace/src/\na.ts`', '/workspace/src/\na.ts']) {
    assert.deepEqual(messageFileReferences(ambiguous, '/workspace'), []);
  }
});

test('行内脚本和系统命令保留文件参数的原文区间与行号', () => {
  const text = '`./scripts/run.sh src/a.ts` 和 `/usr/bin/node src/a.ts:3`';
  const refs = messageFileReferences(text, '/workspace');
  assert.deepEqual(refs.map(r => [r.path, r.line, text.slice(r.startOffset, r.endOffset)]), [
    ['scripts/run.sh', undefined, './scripts/run.sh'],
    ['src/a.ts', undefined, 'src/a.ts'],
    ['src/a.ts', 3, 'src/a.ts:3'],
  ]);
});

test('裸路径不吃句末点号，识别相邻中英文标点并保留文件扩展名', () => {
  const text = '路径：src/a.ts，src/b.ts。 /workspace/src/c.ts; src/d.ts.';
  assert.deepEqual(messageFileReferences(text, '/workspace').map(r => r.path), ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
});

test('英文逗号和分号不引出路径后缀，分号仅在空白或结尾前结束路径', () => {
  const text = '`/w/hello,world.ts` 和 `/w/hello;world.ts` /w/a.ts; /w/b.ts;';
  assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), ['/w/hello', '/w/a.ts', '/w/b.ts']);
});

for (const [name, broken] of [
  ['正文', '/w/src/\nb.ts'], ['行内代码', '`/w/src/\nb.ts`'], ['无扩展名', '/w/src/\nMakefile'],
  ['空格硬换行', '/w/src/  \nb.ts'], ['反斜杠硬换行', '/w/src/\\\nb.ts'],
  ['跨行内代码', '/w/src/\n`b.ts`'], ['跨强调', '/w/src/\n**b.ts**'], ['CRLF', '/w/src/\r\nb.ts'],
  ['文件名中间', '/w/src/lo\nng.ts'], ['下划线开头', '/w/src/\n_b.ts'],
] as const) {
  test(`断行路径不链接片段，也不让后续行号继承其他文件：${name}`, () => {
    for (const prefix of ['a.ts:1 然后 ', '']) {
      const text = `${prefix}${broken} 和 \`:5\`，a.ts:2 和 \`:6\`\n\nc.ts 和 \`:7\``;
      assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), [
        ...(prefix ? ['a.ts:1'] : []), 'a.ts:2', 'c.ts', 'c.ts:7',
      ], text);
    }
  });
}

test('断行仅阻断当前列表项的后续省略引用，普通换行保留关联', () => {
  const text = '- a.ts:1 和 `:2` /w/src/\n  b.ts 和 `:5`\n- a.ts:1 和 `:5`\n\na.ts:1\n和 `:5`';
  assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), ['a.ts:1', 'a.ts:2', 'a.ts:1', 'a.ts:5', 'a.ts:1', 'a.ts:5']);
});

for (const [left, right] of [
  ['/w/src/b.ts:', '5'], ['/w/src/b.ts:12-', '20'], ['/w/src/b.ts:12–', '20'], ['b.ts:', '5'],
] as const) {
  for (const broken of [`${left}\n${right}`, `\`${left}\n${right}\``, `${left}\r\n${right}`, `${left}  \n${right}`, `${left}\\\n${right}`]) {
    test(`行号断开后不继承前一个文件：${JSON.stringify(broken)}`, () => {
      const text = `a.ts:1 然后 ${broken} 和 \`:6\``;
      assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), ['a.ts:1']);
    });
  }
}

for (const [text, expected] of [
  ['a.ts:1 /w/.hid\nden/b.ts `:5`', ['a.ts:1']],
  ['./src/lo\nng/b.ts `:5`', []],
  ['src/lo\nng.ts `:5`', []],
  ['src/lo\nng/b.ts `:5`', ['ng/b.ts']],
  ['支持 and/or\nsrc/a.ts:3 `:5`', ['src/a.ts:3']],
  ['支持读/写\nsrc/a.ts:3 `:5`', ['src/a.ts:3']],
  ['目录 /w/src/\n/w/src/b.ts:4 `:5`', ['/w/src/b.ts:4']],
  ['目录 /w/src/\n`/w/src/b.ts:4`', ['/w/src/b.ts:4']],
  ['修改 src/a.ts\n和 b.ts:3', ['src/a.ts', 'b.ts:3']],
] as const) {
  test(`区分断行片段和独立路径：${JSON.stringify(text)}`, () => {
    assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), expected);
  });
}

test('网址中的斜杠不截断下一行入口或省略行号，网址后的本地路径仍阻断', () => {
  for (const url of ['https://e.com/x/', 'https://e.com/x', 'https://localhost:3000/', 'HTTP://e.com/?q=a/b/',
    'https://e.com/#/a/', 'https://e.com/%20a/', 'https://e.com/~u/', 'ftp://e.com/x/', 'vscode://file/w/src/', 'www.e.com/x/']) {
    for (const newline of ['\n', '\r\n', '  \n', '\\\n']) {
      const text = `a.ts:1 ${url}${newline}\`:5\` 和 ${url}${newline}\`b.ts:3\``;
      assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), ['a.ts:1', 'a.ts:5', 'b.ts:3'], text);
    }
  }
  for (const separator of ['，', ' ']) {
    const text = `a.ts:1 https://e.com${separator}/w/src/\nb.ts 和 \`:5\``;
    assert.deepEqual(messageFileReferences(text, '/w').map(r => r.href), ['a.ts:1'], text);
  }
});
