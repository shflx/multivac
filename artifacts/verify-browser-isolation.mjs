import { tsImport } from 'tsx/esm/api';
import * as runtime from '../apps/server/dist/runtime-config.js';
import { RemoteAccess } from '../apps/server/dist/adapters/http/remote-access.js';
import { loadOrCreateRemoteToken } from '../apps/server/dist/storage/remote-access-token.js';
import { attachMobile } from '../apps/web/tests/device-access-fixture.mjs';
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const assert = process.getBuiltinModule('node:assert/strict');
const baseDir = path.join(process.cwd(), '.local/tmp');
fs.mkdirSync(baseDir, { recursive: true });
const root = fs.mkdtempSync(path.join(baseDir, 'browser-isolation-'));
const production = runtime.resolveRuntimeConfig({}, undefined, root);
const development = runtime.resolveRuntimeConfig({ MULTIVAC_MODE: 'development' }, undefined, root);
const prodToken = loadOrCreateRemoteToken(production.dataDir);
const devToken = loadOrCreateRemoteToken(development.dataDir);
assert.notEqual(prodToken, devToken);
assert.equal(loadOrCreateRemoteToken(production.dataDir), prodToken);
assert.equal(loadOrCreateRemoteToken(development.dataDir), devToken);
const base = { enabled: true, host: '127.0.0.1', origin: '' };
const prod = new RemoteAccess({ ...base, token: prodToken }, Date.now, production.cookieName);
let dev = new RemoteAccess({ ...base, token: devToken }, Date.now, development.cookieName);
// 同主机Cookie jar：忽略端口，所有Cookie同时随两个实例请求发送。
const jar = new Map();
const prodMobile = attachMobile(prod, `http://100.64.0.8:${production.port}`);
const devMobile = attachMobile(dev, `http://100.64.0.8:${development.port}`);
async function signIn(mobile) {
  const session = await mobile.pair();
  const { cookie } = await session();
  assert.match(cookie, /Path=\/; HttpOnly; SameSite=Strict/u);
  const [name, value] = cookie.split(';')[0].split('=');
  jar.set(name, value);
}
function request(config, method = 'GET', endpoint = '/api/access', body) {
  const host = `100.64.0.8:${config.port}`;
  return { method, url: endpoint, headers: { host, origin: `http://${host}`, cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; '), 'content-type': 'application/json' }, socket: { remoteAddress: '192.0.2.10' }, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); } };
}
async function send(auth, config, endpoint, token) {
  const req = request(config, 'POST', endpoint, token === undefined ? undefined : { token });
  const response = { headers: {}, status: 0, setHeader(key, value) { this.headers[key] = value; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end() {} };
  const access = auth.identify(req); assert.ok(access);
  await auth.handle(req, response, access);
  const cookie = response.headers['set-cookie'];
  if (cookie) {
    const [name, value] = cookie.split(';')[0].split('=');
    if (cookie.includes('Max-Age=0')) jar.delete(name); else jar.set(name, value);
    assert.ok(cookie.includes('HttpOnly')); assert.ok(cookie.includes('SameSite=Strict')); assert.ok(cookie.includes('Path=/'));
  }
  return response;
}
const authenticated = (auth, config) => auth.identify(request(config))?.authenticated;
try {
  assert.equal(authenticated(prod, production), false); assert.equal(authenticated(dev, development), false);
  assert.equal((await send(dev, development, '/api/access/login', prodToken)).status, 404);
  assert.equal((await send(prod, production, '/api/access/login', prodToken)).status, 404);
  assert.equal(jar.size, 0);
  await signIn(prodMobile);
  const prodCookie = jar.get(production.cookieName);
  await signIn(devMobile);
  assert.equal(jar.size, 2); assert.equal(jar.get(production.cookieName), prodCookie);
  assert.equal(authenticated(prod, production), true); assert.equal(authenticated(dev, development), true);
  console.log('PASS 独立token持久复用、未登录拒绝、错误token拒绝、同主机Cookie jar双登录与刷新');
  assert.equal((await send(dev, development, '/api/access/logout')).status, 200);
  assert.equal(authenticated(dev, development), false); assert.equal(authenticated(prod, production), true);
  assert.equal(jar.get(production.cookieName), prodCookie);
  console.log('PASS 开发退出仅清理自己的Cookie，生产继续登录');
  await signIn(devMobile);
  let prodClosed = 0; let devClosed = 0;
  prod.bind(prod.identify(request(production)), () => prodClosed++);
  dev.bind(dev.identify(request(development)), () => devClosed++);
  dev.configure({ ...base, token: 'rotated-development-token-fixture-32bytes' });
  assert.equal(devClosed, 1); assert.equal(prodClosed, 0);
  assert.equal(authenticated(dev, development), false); assert.equal(authenticated(prod, production), true);
  await signIn(devMobile);
  assert.equal(authenticated(dev, development), true);
  dev.close(); dev = new RemoteAccess({ ...base, token: devToken }, Date.now, development.cookieName);
  assert.equal(authenticated(dev, development), false); assert.equal(authenticated(prod, production), true);
  console.log('PASS 开发token轮换与重建撤销自己的登录/连接，生产登录及连接保留');
  const local = { method: 'GET', headers: { host: '127.0.0.1:4317', cookie: `${development.cookieName}=bad` }, socket: { remoteAddress: '127.0.0.1', localPort: 4317 } };
  assert.equal(prod.identify(local)?.kind, 'local');
  console.log('PASS 其他实例Cookie不干扰本机身份，默认生产Cookie名称兼容');
  const { default: config } = await tsImport('../apps/web/vite.config.ts', import.meta.url);
  function vite(environment, command = 'serve') {
    const previous = process.env;
    try { process.env = { HOME: root, ...environment }; return config({ command }); }
    finally { process.env = previous; }
  }
  assert.equal(vite({}).server.proxy['/api'].target, 'http://127.0.0.1:4318');
  assert.equal(vite({ MULTIVAC_PORT: '4490' }).server.proxy['/api'].target, 'http://127.0.0.1:4490');
  assert.equal(vite({ MULTIVAC_E2E_API_PORT: '4491' }).server.proxy['/api'].target, 'http://127.0.0.1:4491');
  assert.throws(() => vite({ MULTIVAC_E2E_API_PORT: '4491', MULTIVAC_PORT: '4492' }), /冲突/u);
  assert.equal(vite({}).server.proxy['/api'].changeOrigin, false);
  assert.equal(vite({}).server.proxy['/api'].ws, true); assert.equal(vite({}).server.strictPort, true);
  assert.equal(vite({ MULTIVAC_MODE: 'production' }, 'build').server, undefined);
  assert.throws(() => vite({ MULTIVAC_MODE: 'production' }), /冲突/u);
  console.log('PASS Vite默认/显式/E2E端口及冲突，保留Host、升级代理和严格监听端口；生产构建不解析开发实例');
  console.log('限制：执行真实鉴权和配置源码，HTTP对象与Cookie jar为测试替身；没有启动浏览器、Vite或双应用服务。');
} finally { prodMobile.close(); devMobile.close(); dev.close(); fs.rmSync(root, { recursive: true, force: true }); }
