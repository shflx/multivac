import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { mobileTranscript } from '../../server/dist/application/mobile-access-service.js';
import { mobileHmac } from '../../server/dist/modules/mobile/authentication.js';

// 与原生端一样先验证服务端证明，配对完成后只用派生密钥换票。
export async function pairDevice({ instanceId, deviceId, origin, key }, post) {
  let secret = Buffer.from(key, 'base64url');
  async function prove(op, ...args) {
    const clientNonce = randomBytes(32).toString('base64url');
    const start = { protocol: 1, bridge: 2, instanceId, deviceId, origin, op, clientNonce };
    const { serverNonce, serverProof } = await post('challenge', start);
    const fields = mobileTranscript(start, serverNonce);
    assert.ok(serverProof === mobileHmac(secret, 'mv/server/1', ...fields).toString('base64url'));
    const clientProof = mobileHmac(secret, 'mv/client/1', ...fields, ...args).toString('base64url');
    return { clientNonce, proof: { serverNonce, clientProof } };
  }
  const name = '验证手机';
  const { clientNonce, proof } = await prove('pair', name);
  await post('pair', { ...proof, name });
  secret = mobileHmac(secret, 'mv/active/1', clientNonce);
  return async () => post('session', (await prove('session')).proof);
}

// 只读服务端默认参数生成的无损 PNG。复用 qrcode 的保留位、掩码和分块表，不处理相机图像。
async function readQr(png) {
  const { default: sharp } = await import('sharp');
  const { default: QRCode } = await import('qrcode');
  const { default: mask } = await import('qrcode/lib/core/mask-pattern.js');
  const { default: ec } = await import('qrcode/lib/core/error-correction-code.js');
  const { default: utils } = await import('qrcode/lib/core/utils.js');
  const { data, info } = await sharp(png).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const size = info.width / 4 - 8, version = (size - 17) / 4;
  assert.ok(info.width === info.height && Number.isInteger(version));
  const pixel = (r, c) => Number(data[(4 * r + 18) * info.width + 4 * c + 18] < 128);
  const symbol = Array.from({ length: 8 }, (_, maskPattern) => QRCode.create('x', { version, maskPattern }))
    .find(({ modules }) => Array.from({ length: 8 }, (_, i) => size - 1 - i).every(c => modules.get(8, c) === pixel(8, c)));
  assert.ok(symbol, '配对码格式无效');
  const { modules, errorCorrectionLevel: level } = symbol;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) modules.data[r * size + c] = pixel(r, c);
  mask.applyMask(symbol.maskPattern, modules);
  const bits = [];
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) if (!modules.isReserved(r, c)) bits.push(modules.get(r, c));
    }
    up = !up;
  }
  const count = ec.getBlocksCount(version, level);
  const length = utils.getSymbolTotalCodewords(version) - ec.getTotalCodewordsCount(version, level);
  const blocks = Array.from({ length: count }, () => []);
  for (let i = 0; i < length; i++) {
    const index = i < length - length % count ? i % count : count - (length - i);
    blocks[index].push(...bits.slice(i * 8, i * 8 + 8));
  }
  const stream = blocks.flat().join('');
  let offset = 0, text = '';
  function take(n) {
    assert.ok(offset + n <= stream.length, '配对码数据不完整');
    const value = parseInt(stream.slice(offset, offset + n), 2); offset += n; return value;
  }
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  while (offset + 4 <= stream.length) {
    const mode = take(4);
    if (!mode) break;
    assert.ok([1, 2, 4].includes(mode));
    const large = version >= 10;
    let n = take(mode === 4 ? (large ? 16 : 8) : (mode === 1 ? 10 : 9) + (large ? 2 : 0));
    while (n > 0) {
      if (mode === 4) { text += String.fromCharCode(take(8)); n--; }
      else if (mode === 1) {
        const digits = Math.min(n, 3); text += String(take(1 + digits * 3)).padStart(digits, '0'); n -= digits;
      } else if (n === 1) { text += alphabet[take(6)]; n--; }
      else { const v = take(11); text += alphabet[Math.floor(v / 45)] + alphabet[v % 45]; n -= 2; }
    }
  }
  assert.ok(text.startsWith('{') && text.endsWith('}'), '配对码解析失败');
  return JSON.parse(text);
}

/**
 * @param {number} port
 * @param {(key: string) => void} [onSecret] 供设备测试核对日志未输出配对凭据。
 */
export async function pairHttp(port, onSecret = () => {}) {
  const local = `http://127.0.0.1:${port}`, host = `100.64.0.8:${port}`, origin = `http://${host}`;
  const image = await fetch(`${local}/api/mobile/pairing-qr`, { method: 'POST', headers: { origin: local, 'content-type': 'application/json' }, body: JSON.stringify({ origin }) });
  assert.equal(image.status, 200);
  const qr = await readQr(Buffer.from(await image.arrayBuffer()));
  assert.equal(qr.origin, origin);
  onSecret(qr.key);
  const session = await pairDevice(qr, (action, body) => new Promise((resolve, reject) => {
    const req = request(`${local}/api/mobile/${action}`, { method: 'POST', headers: { host, origin, 'content-type': 'application/json' } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`${action}: ${res.statusCode}`));
        const reply = JSON.parse(Buffer.concat(chunks).toString());
        resolve({ ...reply, cookie: res.headers['set-cookie']?.[0] });
      });
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  }));
  return { session, origin, host };
}
