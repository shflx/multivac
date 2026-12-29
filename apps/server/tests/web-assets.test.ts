import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createWebAssetsHandler } from '../src/adapters/http/web-assets.js';

const assets = {
  'whiteboard/fonts/Excalifont/Excalifont-Regular-123.woff2': 'font/woff2',
  'pdf.worker.min-test.mjs': 'text/javascript; charset=utf-8',
  'index-test.js': 'text/javascript; charset=utf-8',
  'index-test.css': 'text/css; charset=utf-8',
  'icon-test.svg': 'image/svg+xml',
  'logo-test.png': 'image/png',
  'font-test.woff2': 'font/woff2',
};

async function serveFixtures(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'multivac-web-assets-'));
  const directory = join(root, 'assets');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(directory, 'a'), { recursive: true });
  await mkdir(join(directory, 'whiteboard/fonts/Excalifont'), { recursive: true });
  await writeFile(join(root, 'index.html'), '<!doctype html>');
  const files = [...Object.keys(assets), 'whiteboard/fonts/Excalifont/x.js', 'a/b.js', '.hidden.js', 'a..b.js', 'x.js.map', 'x.json'];
  await Promise.all(files.map(file => writeFile(join(directory, file), file)));
  await symlink('index-test.js', join(directory, 'link.js'));

  const handle = createWebAssetsHandler(root);
  const server = createServer(async (incoming, response) => {
    if (await handle(incoming, response)) return;
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  // 使用原始 HTTP 请求路径，避免客户端在发送前折叠点路径段或反斜杠。
  return (path: string, method = 'GET') => new Promise<{ status: number | undefined; contentType: string | undefined; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port: address.port, path, method, agent: false }, response => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, contentType: response.headers['content-type'], body }));
    }).on('error', reject).end();
  });
}

test('构建资源支持多段文件名的模块 worker 和既有静态文件类型', async t => {
  const send = await serveFixtures(t);
  for (const [file, contentType] of Object.entries(assets)) {
    assert.deepEqual(await send(`/assets/${file}`), { status: 200, contentType, body: file });
  }
  assert.deepEqual(await send('/assets/pdf.worker.min-test.mjs', 'HEAD'), {
    status: 200, contentType: 'text/javascript; charset=utf-8', body: '',
  });
  for (const path of ['/', '/index.html']) {
    assert.deepEqual(await send(path), { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html>' });
  }
});

test('静态处理器不处理非白名单的原始路径和方法', async t => {
  const send = await serveFixtures(t);
  const invalid = [
    '/assets/whiteboard/fonts/Excalifont/x.js', '/assets/whiteboard/fonts/../Excalifont/Excalifont-Regular-123.woff2',
    '/assets/../index.html', '/assets/%2e%2e/index.html', '/assets/..%2fx.js',
    '/assets/a/b.js', '/assets/.hidden.js', '/assets/a..b.js', '/assets\\index-test.js',
    '/assets/%69ndex-test.js', '/assets/index-test.js?v=1', '/assets/index-test.js?',
    '/assets/x.js.map', '/assets/x.json', '/assets/link.js',
  ];
  for (const path of invalid) {
    await t.test(path, async () => { assert.equal((await send(path)).status, 404); });
  }
  assert.equal((await send('/assets/index-test.js', 'POST')).status, 404);
});

test('哈希脚本协商 gzip，入口不缓存，HEAD 和拒绝压缩仍保持正确长度', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-encoding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  const script = 'let value = 123;\n'.repeat(300);
  await writeFile(join(root, 'assets/index-CulGl7yJ.js'), script);
  await writeFile(join(root, 'index.html'), '入口');
  const handle = createWebAssetsHandler(root);
  const server = createServer((req, res) => void handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const url = `${base}/assets/index-CulGl7yJ.js`;
  const res = await fetch(url);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.equal(res.headers.get('vary'), 'Accept-Encoding');
  assert.match(res.headers.get('cache-control')!, /immutable/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('content-security-policy'));
  assert.ok(Number(res.headers.get('content-length')) < script.length);
  assert.equal(await res.text(), script);
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), res.headers.get('content-length'));
  assert.equal(await head.text(), '');
  const plain = await fetch(url, { headers: { 'accept-encoding': 'gzip;q=0, *' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(Number(plain.headers.get('content-length')), script.length);
  assert.equal(await plain.text(), script);
  assert.equal((await fetch(base)).headers.get('cache-control'), 'no-store');
});
