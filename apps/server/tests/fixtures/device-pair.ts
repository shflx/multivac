import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { mock } from 'node:test';
import { MobileQr, MobileChallenge, MobileSession, type MobileStart } from '@multivac/contracts';
import QRCode from 'qrcode';
import { mobileTranscript } from '../../src/application/mobile-access-service.js';
import { checkSchema } from '../../src/modules/validation.js';
import { mobileHmac } from '../../src/modules/mobile/authentication.js';

export async function testWebRoot(root: string) {
  const webRoot = join(root, 'web');
  await mkdir(webRoot, { recursive: true });
  await writeFile(join(webRoot, 'mobile-manifest.json'), JSON.stringify({ protocol: 1, minBridge: 2, maxBridge: 2, webBuild: 'test' }));
  return webRoot;
}

export async function pairDevice(port: number) {
  const host = `100.64.0.8:${port}`, origin = `http://${host}`, local = `http://127.0.0.1:${port}`;
  function post(action: string, input: unknown) {
    return new Promise<{ headers: IncomingHttpHeaders; data: Buffer }>((resolve, reject) => {
      const headers = action === 'pairing-qr' ? { origin: local } : { host, origin };
      const req = request(`${local}/api/mobile/${action}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => res.statusCode === 200 ? resolve({ headers: res.headers, data: Buffer.concat(chunks) }) : reject(new Error(`${action}: ${res.statusCode}`)));
      });
      req.on('error', reject); req.end(JSON.stringify(input));
    });
  }
  // 与集成测试一样，观察真实 PNG 编码器的输入代替相机；不修改配对结果。
  const encoder = mock.method(QRCode, 'toBuffer');
  let qr: unknown;
  try {
    const image = await post('pairing-qr', { origin });
    assert.equal(image.headers['content-type'], 'image/png');
    qr = JSON.parse(String(encoder.mock.calls.at(-1)?.arguments[0]));
  } finally { encoder.mock.restore(); }
  assert.ok(checkSchema(MobileQr, qr));
  assert.equal(qr.origin, origin);
  const { deviceId, instanceId } = qr;
  let key: Buffer = Buffer.from(qr.key, 'base64url');
  async function prove(op: MobileStart['op'], ...args: string[]) {
    const clientNonce = randomBytes(32).toString('base64url');
    const start: MobileStart = { protocol: 1, bridge: 2, deviceId, instanceId, origin, op, clientNonce };
    const challenge: unknown = JSON.parse((await post('challenge', start)).data.toString());
    assert.ok(checkSchema(MobileChallenge, challenge));
    const { serverNonce, serverProof } = challenge;
    const transcript = mobileTranscript(start, serverNonce);
    assert.ok(serverProof === mobileHmac(key, 'mv/server/1', ...transcript).toString('base64url'));
    const clientProof = mobileHmac(key, 'mv/client/1', ...transcript, ...args).toString('base64url');
    return { clientNonce, proof: { serverNonce, clientProof } };
  }
  const name = '测试手机';
  const { proof, clientNonce } = await prove('pair', name);
  await post('pair', { ...proof, name });
  key = mobileHmac(key, 'mv/active/1', clientNonce);
  async function session() {
    const { headers, data } = await post('session', (await prove('session')).proof);
    assert.ok(checkSchema(MobileSession, JSON.parse(data.toString())));
    const ticket = headers['set-cookie']?.[0];
    assert.ok(ticket && ticket.includes('HttpOnly') && ticket.includes('SameSite=Strict') && ticket.includes('Max-Age=43200'));
    return { host, origin, cookie: ticket.split(';')[0]! };
  }
  return { deviceId, session };
}
