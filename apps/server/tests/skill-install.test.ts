import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import dns from 'node:dns/promises';
import https, { type RequestOptions } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { GLOBAL_ASSISTANT_SESSION_ID as sessionId } from '@multivac/contracts';
import { fixture } from './fixtures/skill-fixture.js';
import { testToolServices } from './fixtures/tool-services.js';
import { InternalToolService, MULTIVAC_INTERNAL_TOOLS, WORK_SESSION_TASK_TOOLS, WORK_SESSION_TERMINAL_TOOLS } from '../src/application/internal-tools/index.js';
import { TASK_EXECUTION_TOOLS } from '../src/application/internal-tools/task-execution-tools.js';
import { SUBAGENT_GIT_TOOLS } from '../src/application/internal-tools/subagent-git-tools.js';
import { READING_PAGE_TOOLS } from '../src/application/internal-tools/reading-page-tools.js';
import { previewSkillInstall } from '../src/application/skill-install.js';
import { createInstallSkillKind } from '../src/application/proposals/skill-proposals.js';
import { ProposalService } from '../src/application/proposals/proposal-service.js';
import { createProposalRequestHandler } from '../src/adapters/http/proposal-routes.js';
import { markDeviceRequest as markRemoteRequest } from './fixtures/device-policy.js';
import { downloadSkill, type SkillNetwork } from '../src/modules/skills/skill-download.js';
import { unzipSkill } from '../src/modules/skills/skill-package.js';
import { toolInputText } from '../src/runtime/executors/pi-event-mapper.js';

const md = Buffer.from('---\nname: sample\ndescription: 示例\n---\n正文');
const zip = Buffer.from(zipSync({ 'sample/SKILL.md': md }));
const sha = 'a'.repeat(40);
const url = 'https://skills.example/sample.zip';
const toolName = 'propose_install_skill';
function response(bytes: Buffer, statusCode = 200, location?: string) {
  return { statusCode, headers: { location }, body: (async function* () { yield bytes; })(), close() {} };
}
const network: SkillNetwork = {
  resolve: async () => ['8.8.8.8'],
  async request(target, address) {
    assert.equal(address, '8.8.8.8');
    if (target.hostname === 'api.github.com') return target.pathname.endsWith('/feature%2Fref')
      ? response(Buffer.from(JSON.stringify({ sha }))) : response(Buffer.alloc(0), 404);
    if (target.hostname === 'codeload.github.com') {
      assert.equal(target.pathname, `/owner/repo/zip/${sha}`);
      return response(Buffer.from(zipSync({ 'repo/sub/SKILL.md': md, 'repo/other.bin': Buffer.alloc(3 * 1024 * 1024) })));
    }
    assert.equal(target.href, url);
    return response(zip);
  },
};
function setup() {
  const f = fixture();
  const proposals = new ProposalService({ repository: f.store.proposals, kinds: [createInstallSkillKind(() => f.service)] });
  const env: Parameters<typeof previewSkillInstall>[3] = {
    dataDir: join(f.root, 'packages'), workingDirectory: { kind: 'multivac', path: f.root }, network,
    authorize: async () => { throw Error('不应请求授权'); },
  };
  const turn = { commandId: 'turn', windowId: null, localPrompt: true };
  const tools = new InternalToolService({ tools: MULTIVAC_INTERNAL_TOOLS, calls: f.store.internalToolCalls,
    currentTurn: () => turn, proposals,
    services: testToolServices({ installSkillPreview: (input, call) => previewSkillInstall(f.service, input, call, env) }),
  });
  let n = 0;
  const invoke = (args: unknown, signal = new AbortController().signal) => tools.invoke({
    assistantSessionId: sessionId, toolName, toolCallId: `tool-${++n}`, args,
  }, signal);
  async function submit(args: unknown) {
    const result = await invoke(args);
    assert.ok(result.ok, JSON.stringify(result));
    return proposals.list(sessionId).at(-1)!;
  }
  return { ...f, turn, env, proposals, invoke, submit };
}

for (const kind of ['目录', 'ZIP', 'HTTPS', 'GitHub']) test(`${kind} 安装核对真实登记、范围与重复确认`, async t => {
  const f = setup(); t.after(f.close);
  const local = join(f.root, 'package.zip');
  writeFileSync(local, zip);
  const sentinel = join(f.root, 'executed');
  mkdirSync(join(f.source, 'scripts'));
  writeFileSync(join(f.source, 'scripts/run.cjs'), `require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'secret-script')`);
  const source = kind === '目录' ? f.source : kind === 'ZIP' ? local : kind === 'HTTPS' ? url : 'https://github.com/owner/repo/tree/feature/ref/sub';
  const proposal = await f.submit({ source, projectId: 'project' });
  assert.doesNotMatch(JSON.stringify(proposal), /secret-script/);
  assert.equal(f.service.list().length, 0);
  f.write('changed');
  const decide = () => f.proposals.decide(sessionId, proposal.proposalId, 'confirm');
  assert.equal((await decide()).status, 'executed');
  assert.equal((await decide()).status, 'executed');
  assert.equal(f.service.list().length, 1);
  const record = f.service.list()[0]!;
  assert.equal(record.projectId, 'project');
  assert.equal(record.name, 'sample');
  assert.match(f.service.detail(record.skillId).body, kind === '目录' ? /first/ : /正文/);
  if (kind === 'GitHub') assert.ok(record.source.includes(`feature/ref · SHA ${sha} · /sub`));
  assert.equal(existsSync(sentinel), false);
});

test('取消与设置页旁路不登记；同名拒绝；更新保留历史，过期拒绝', async t => {
  const f = setup(); t.after(f.close);
  const source = f.source;
  const cancel = await f.submit({ source });
  await f.proposals.decide(sessionId, cancel.proposalId, 'cancel');
  assert.throws(() => f.service.confirm('direct', (cancel.payload as { previewId: string }).previewId));
  assert.equal(f.service.list().length, 0);
  const first = await f.submit({ source });
  const competing = await f.submit({ source });
  await f.proposals.decide(sessionId, first.proposalId, 'confirm');
  assert.equal((await f.proposals.decide(sessionId, competing.proposalId, 'confirm')).status, 'expired');
  assert.match((await f.submit({ source })).problem!, /同名/);
  const { skillId, revision, version } = f.service.list()[0]!;
  f.write('next');
  const update = { source, skillId, revision };
  const edit = await f.submit(update);
  const stale = await f.submit(update);
  assert.match(JSON.stringify(edit.preview), /SKILL.md/);
  assert.equal((await f.proposals.decide(sessionId, edit.proposalId, 'confirm')).status, 'executed');
  assert.equal((await f.proposals.decide(sessionId, stale.proposalId, 'confirm')).status, 'expired');
  assert.equal((await f.invoke(update)).ok, false);
  assert.match(f.service.detail(skillId, version).body, /first/);
  assert.match(f.service.detail(skillId).body, /next/);
});

test('拒绝、超时、停止、授权期间替换、内部目录和无效正文均不提议', async t => {
  const f = setup(); t.after(f.close);
  f.env.workingDirectory.path = join(f.root, 'packages');
  const source = f.source;
  for (const reason of ['拒绝', '超时']) {
    f.env.authorize = async request => {
      assert.equal(request.targetPath, source);
      return { allowed: false, reason, endTurn: true };
    };
    assert.deepEqual(await f.invoke({ source }), { ok: false, reason });
  }
  const stop = new AbortController();
  f.env.authorize = async () => { stop.abort(); return { allowed: true }; };
  assert.equal((await f.invoke({ source }, stop.signal)).ok, false);
  f.env.authorize = async () => {
    renameSync(source, source + '-old'); mkdirSync(source); f.write('replaced'); return { allowed: true };
  };
  assert.equal((await f.invoke({ source })).ok, false);
  assert.equal((await f.invoke({ source: f.env.dataDir })).ok, false);
  f.env.authorize = async () => ({ allowed: true });
  writeFileSync(join(source, 'SKILL.md'), 'invalid');
  assert.equal((await f.invoke({ source })).ok, false);
  assert.deepEqual(f.proposals.list(sessionId), []);
  assert.deepEqual(f.service.list(), []);
});

test('限定全局工具集；远程禁止提出及确认，允许取消', async t => {
  for (const tools of [WORK_SESSION_TASK_TOOLS, WORK_SESSION_TERMINAL_TOOLS, TASK_EXECUTION_TOOLS, SUBAGENT_GIT_TOOLS, READING_PAGE_TOOLS])
    assert.ok(!tools.some(tool => tool.name === toolName));
  const f = setup(); t.after(f.close);
  f.turn.localPrompt = false;
  assert.equal((await f.invoke({ source: f.source })).ok, false);
  f.turn.localPrompt = true;
  const secret = { source: url + '?signature=secret' };
  const result = await f.invoke(secret);
  assert.ok(!result.ok);
  assert.doesNotMatch(JSON.stringify(result) + toolInputText(toolName, secret), /secret/);
  assert.deepEqual(f.proposals.list(sessionId), []);
  const p = await f.submit({ source: f.source });
  const handle = createProposalRequestHandler(f.proposals);
  const server = createServer((req, res) => { markRemoteRequest(req); void handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const decide = (decision: string) => fetch(`http://127.0.0.1:${addr.port}/api/assistant/proposals/${p.proposalId}/decision`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }),
  });
  assert.equal((await decide('confirm')).status, 403);
  assert.equal((await decide('cancel')).status, 200);
  assert.deepEqual(f.service.list(), []);
});

test('拒绝过大响应，超时停止，连接绑定已检查地址', async () => {
  const stop = new AbortController();
  const run = (net: SkillNetwork) => downloadSkill(url, stop.signal, net);
  await assert.rejects(run({ ...network, request: async () => response(Buffer.alloc(16 * 1024 * 1024 + 1)) }), /超过/);
  let first = true;
  assert.deepEqual((await run({ ...network, resolve: async () => { const ip = first ? '8.8.8.8' : '127.0.0.1'; first = false; return [ip]; } })).bytes, zip);
  const slow = { ...network, resolve: async () => { await new Promise(resolve => setTimeout(resolve, 40)); return ['8.8.8.8']; } };
  await assert.rejects(downloadSkill(url, stop.signal, slow, 5), /超时/);
  const pending = run(slow); stop.abort(); await assert.rejects(pending, /停止/);
});

test('上传与安装共用 ZIP 拒绝穿越、链接、重复项、加密、炸弹与虚报大小', async () => {
  for (const path of ['../a', '/a', 'a\\b', 'a/../b']) await assert.rejects(unzipSkill(Buffer.from(zipSync({ [path]: md }))));
  const duplicate = Buffer.from(zipSync({ a: md, b: md }));
  duplicate[duplicate.lastIndexOf('PK\x01\x02') + 46] = 97;
  await assert.rejects(unzipSkill(duplicate));
  for (const variant of ['link', 'encrypted', 'large', 'lie']) {
    const bomb = Buffer.from(zipSync({ 'SKILL.md': Buffer.alloc(3 * 1024 * 1024) }));
    const i = bomb.indexOf('PK\x01\x02');
    if (variant === 'link') { const link = Buffer.from(zip); link.writeUInt16LE(0xa1ff, link.indexOf('PK\x01\x02') + 40); await assert.rejects(unzipSkill(link), /链接/); continue; }
    if (variant === 'encrypted') bomb[i + 8] |= 1;
    if (variant === 'lie') bomb.writeUInt32LE(1, i + 24);
    await assert.rejects(unzipSkill(bomb));
  }
});

test('GitHub 根目录按 HEAD 解析，不代选子包；无效响应不生成提议', async t => {
  const f = setup(); t.after(f.close);
  const source = 'https://github.com/owner/repo';
  let archive = Buffer.from(zipSync({ 'root/sub/SKILL.md': md }));
  f.env.network = { ...network, request: async target => {
    if (target.hostname === 'api.github.com') {
      assert.equal(target.pathname, '/repos/owner/repo/commits/HEAD');
      return response(Buffer.from(JSON.stringify({ sha })));
    }
    return response(archive);
  } };
  assert.equal((await f.invoke({ source })).ok, false);
  archive = Buffer.from('not zip');
  assert.equal((await f.invoke({ source })).ok, false);
  assert.deepEqual(f.proposals.list(sessionId), []);
  archive = zip;
  const p = await f.submit({ source });
  assert.equal((await f.proposals.decide(sessionId, p.proposalId, 'confirm')).status, 'executed');
  assert.equal(f.service.list()[0]!.projectId, null);
});

test('设置上传使用同一 ZIP 校验，拒绝超限和损坏后仍可正常导入', async t => {
  const f = fixture(); t.after(f.close);
  const upload = (content: Buffer) => f.service.previewUpload({ projectId: null, displayName: '', label: 'demo.zip',
    content: { kind: 'zip', data: content.toString('base64') } });
  await assert.rejects(upload(Buffer.from(zipSync({ 'a': Buffer.alloc(3 * 1024 * 1024) }))));
  await assert.rejects(upload(zip.subarray(1, 12)));
  const preview = await upload(zip);
  assert.equal(f.service.confirm('upload', preview.previewId).name, 'sample');
});

test('GitHub 子目录只检查目标内链接和文件名，目标外仍受路径与归档预算限制', async t => {
  const f = setup(); t.after(f.close);
  const source = 'https://github.com/owner/repo/tree/feature/ref/sub';
  const archive = (path: string) => Buffer.from(zipSync({ 'repo/sub/SKILL.md': md, [path]: md }));
  const link = (path: string) => {
    const bytes = archive(path);
    bytes.writeUInt16LE(0xa1ff, bytes.lastIndexOf('PK\x01\x02') + 40);
    return bytes;
  };
  for (const path of ['repo/other/../a', 'repo/other/a\0b', 'repo/other/a\\b', '/repo/a', 'other/a'])
    await assert.rejects(unzipSkill(archive(path), 'sub'));
  const huge = archive('repo/other/a');
  huge.writeUInt32LE(129 * 1024 * 1024, huge.lastIndexOf('PK\x01\x02') + 24);
  await assert.rejects(unzipSkill(huge, 'sub'), /大小/);
  await assert.rejects(unzipSkill(link('repo/sub/link'), 'sub'), /链接/);
  assert.deepEqual((await unzipSkill(link('repo/sub/.agents/link'), 'sub')).ignored, ['.agents']);
  await assert.rejects(unzipSkill(archive('repo/sub/.agents/../a'), 'sub'));
  f.env.network = { ...network, request: async (...args) => args[0].hostname === 'api.github.com'
    ? network.request(...args) : response(link('repo/other/bad:name')) };
  const p = await f.submit({ source });
  assert.equal((await f.proposals.decide(sessionId, p.proposalId, 'confirm')).status, 'executed');
  assert.equal(f.service.list()[0]!.name, 'sample');
});

test('GitHub 只忽略第一层任意隐藏条目，确认预览列出实际忽略项且不登记', async t => {
  const f = setup(); t.after(f.close);
  const source = 'https://github.com/owner/repo';
  const archive = (...paths: string[]) => Buffer.from(zipSync(Object.fromEntries(['SKILL.md', ...paths].map(p => [`repo/${p}`, md]))));
  let bytes = zip;
  f.env.network = { ...network, request: async target => target.hostname === 'api.github.com'
    ? response(Buffer.from(JSON.stringify({ sha }))) : response(bytes) };
  for (const path of ['nested/.gitignore', 'nested/.agents/config']) {
    bytes = archive(path);
    assert.equal((await f.invoke({ source })).ok, false, path);
  }
  const longNames = Array.from({ length: 520 }, (_, i) => `.${'x'.repeat(250)}${i}`);
  bytes = archive('.env', '.agents/a', '.agents/b', '.DS_Store', '.cursor-plugin/plugin.json', '.github/a', ...longNames);
  const p = await f.submit({ source });
  assert.partialDeepStrictEqual(p.preview, { ignored: ['.DS_Store', '.agents', '.cursor-plugin', '.env', '.github', ...longNames.sort()] });
  assert.equal((await f.proposals.decide(sessionId, p.proposalId, 'confirm')).status, 'executed');
  assert.deepEqual(Object.keys(f.service.packages.read(f.service.list()[0]!.version).files), ['SKILL.md']);
});

test('本机目录、本机 ZIP、HTTPS 直链和设置上传仍拒绝 .env', async t => {
  const f = setup(); t.after(f.close);
  const bytes = Buffer.from(zipSync({ 'sample/SKILL.md': md, 'sample/.env': md }));
  const local = join(f.root, 'sample.zip');
  writeFileSync(local, bytes);
  writeFileSync(join(f.source, '.env'), md);
  f.env.network = { ...network, request: async () => response(bytes) };
  for (const source of [f.source, local, url]) assert.equal((await f.invoke({ source })).ok, false, source);
  await assert.rejects(f.service.previewUpload({ projectId: null, displayName: '', label: 'sample.zip',
    content: { kind: 'zip', data: bytes.toString('base64') } }), /隐藏/);
  assert.deepEqual(f.proposals.list(sessionId), []);
});

test('直链和重定向均拒绝非公网及混合解析，不向被拒地址发请求', async () => {
  const signal = new AbortController().signal;
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '100.64.1.1', '169.254.1.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1']) {
    for (const addresses of [[ip], ['8.8.8.8', ip], ['198.18.0.1', ip]]) {
      for (const redirect of [false, true]) {
        const requests: string[] = [];
        await assert.rejects(downloadSkill(url, signal, {
          resolve: async host => redirect && host === 'skills.example' ? ['8.8.8.8'] : addresses,
          request: async target => { requests.push(target.href); return response(zip, 302, 'https://cdn.example/a'); },
        }), /公网/);
        assert.deepEqual(requests, redirect ? [url] : []);
      }
    }
  }
});

test('输入拒绝查询串；每跳均拒绝 HTTP、凭据、IP、非标端口和片段', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(downloadSkill(url + '?signature=secret', signal, network), /查询串/);
  for (const link of ['http://example.com/a.zip', 'https://127.0.0.1/a.zip', 'https://user:pass@example.org/a.zip', 'https://example.org:8443/a.zip', url + '#part']) {
    const requests: string[] = [];
    const net = { ...network, request: async (target: URL) => { requests.push(target.href); return response(zip, 302, link); } };
    await assert.rejects(downloadSkill(link, signal, net));
    assert.deepEqual(requests, []);
    await assert.rejects(downloadSkill(url, signal, net));
    assert.deepEqual(requests, [url]);
  }
});

test('GitHub 仓库与 ZIP 直链逐跳接受代理虚拟地址', async () => {
  const signal = new AbortController().signal;
  const fake: SkillNetwork = {
    resolve: async () => ['198.19.0.1', '198.18.0.1'],
    request: async target => target.hostname === 'api.github.com' ? response(Buffer.from(JSON.stringify({ sha })))
      : target.hostname === 'cdn.example' ? response(zip) : response(zip, 302, 'https://cdn.example/download'),
  };
  for (const source of [url, 'https://github.com/owner/repo', 'https://github.com/owner/repo/archive/main.zip', 'https://github.com/owner/repo/releases/download/v1/sample.zip'])
    assert.deepEqual((await downloadSkill(source, signal, fake)).bytes, zip);
});

test('签名重定向只用于匿名 HTTPS 请求，确认卡和登记保留原始直链', async t => {
  const f = setup(); t.after(f.close);
  delete f.env.network;
  const signedPath = '/download?signature=secret%2Btoken&expires=123';
  const requests: RequestOptions[] = [];
  t.mock.method(dns, 'lookup', async () => [{ address: '198.18.0.2', family: 4 }]);
  t.mock.method(https, 'get', (options: RequestOptions, respond: (stream: Readable) => void) => {
    requests.push(options);
    const first = requests.length === 1;
    const stream = Readable.from([zip]);
    respond(Object.assign(stream, { statusCode: first ? 302 : 200,
      headers: first ? { location: 'https://cdn.example' + signedPath, 'set-cookie': ['id=secret'] } : {} }));
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const proposal = await f.submit({ source: url });
  assert.deepEqual(requests.map(r => r.path), ['/sample.zip', signedPath]);
  for (const request of requests) {
    assert.equal(request.auth, undefined);
    assert.doesNotMatch(Object.keys(request.headers ?? {}).join(' '), /authorization|cookie/iu);
    assert.equal(request.rejectUnauthorized, true);
  }
  assert.doesNotMatch(JSON.stringify(proposal), /cdn\.example|secret/);
  assert.deepEqual(f.service.list(), []);
  assert.equal((await f.proposals.decide(sessionId, proposal.proposalId, 'confirm')).status, 'executed');
  assert.equal(f.service.list()[0]!.source, 'install:' + url);
});

test('签名重定向的网络错误不回显临时地址', async () => {
  const signed = 'https://cdn.example/download?signature=secret';
  await assert.rejects(downloadSkill(url, new AbortController().signal, {
    ...network,
    request: async target => {
      if (target.href === url) return response(zip, 302, signed);
      throw new Error(`GET ${target.href} failed`);
    },
  }), { message: 'Skill 下载失败或链接无效。' });
});
