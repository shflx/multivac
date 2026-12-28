import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Type } from 'typebox';
import { checkSchema } from '../validation.js';
import { MAX_ARCHIVE, SkillError } from './skill-package.js';

interface Response {
  statusCode: number | undefined;
  headers: { location?: string | undefined };
  body: AsyncIterable<Uint8Array>;
  close(): void;
}
export interface SkillNetwork {
  resolve(host: string): Promise<string[]>;
  request(url: URL, address: string, signal: AbortSignal): Promise<Response>;
}

const network: SkillNetwork = {
  resolve: async host => (await lookup(host, { all: true })).map(item => item.address),
  request: (url, address, signal) => new Promise((resolve, reject) => {
    // 直接连接已审核的 IP；证书和 Host 仍绑定原域名，不使用全局代理或连接池。
    get({ hostname: address, servername: url.hostname, path: url.pathname + url.search, port: 443,
      agent: false, signal, rejectUnauthorized: true,
      headers: { Host: url.hostname, 'User-Agent': 'Multivac-Skill' },
    }, res => resolve({ statusCode: res.statusCode, headers: res.headers, body: res, close: () => res.destroy() }))
      .on('error', reject);
  }),
};

// 保留代理 fake-ip 网段 198.18.0.0/15 可用：每跳仍强制 HTTPS 并校验证书及主机名。
const blocked = new BlockList();
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24',
  '192.168.0.0/16', '192.175.48.0/24', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20']) {
  const [ip, prefix] = subnet.split('/');
  blocked.addSubnet(ip!, Number(prefix), ip!.includes(':') ? 'ipv6' : 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
function allowedAddress(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip);
  return isIP(ip) === 6 && !ip.includes('%') && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}
function checkedUrl(value: string, base?: URL) {
  if (!base && !/^https:\/\//iu.test(value)) throw new SkillError('请提供公开 HTTPS 链接。');
  if (!base && value.includes('?')) throw new SkillError('请提供不含查询串的公开 HTTPS 链接。');
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || /[#\\\s]/u.test(value) ||
      isIP(url.hostname.replace(/^\[|\]$/gu, '')) || !url.hostname.includes('.') || url.hostname.endsWith('.'))
    throw new SkillError('仅接受无凭据和片段的公网 HTTPS 域名链接（443）。');
  return url;
}

const Commit = Type.Object({ sha: Type.String({ pattern: '^[a-f0-9]{40}$' }) });
export async function downloadSkill(source: string, stop: AbortSignal, net = network, timeout = 30000) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(timeout)]);
  let remaining = MAX_ARCHIVE;
  async function read(url: URL, kind: 'commit' | 'archive'): Promise<Buffer | null> {
    for (let hops = 0; hops <= 4; hops++) {
      signal.throwIfAborted();
      const addresses = await net.resolve(url.hostname);
      signal.throwIfAborted();
      if (!addresses.length || !addresses.every(allowedAddress)) throw new SkillError('Skill 来源未解析到纯公网地址。');
      const response = await net.request(url, addresses[0]!, signal);
      try {
        const status = response.statusCode;
        if (status && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          url = checkedUrl(response.headers.location, url);
          continue;
        }
        if (kind === 'commit' && (status === 404 || status === 422)) return null;
        if (status !== 200) throw new SkillError('下载失败，请检查公开地址或 GitHub 访问限额。');
        const chunks: Uint8Array[] = [];
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          if ((remaining -= chunk.byteLength) < 0) throw new SkillError('Skill 下载超过 16 MiB。', 413);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      } finally { response.close(); }
    }
    throw new SkillError('下载重定向次数过多。');
  }
  async function run() {
    const url = checkedUrl(source);
    if (url.hostname !== 'github.com' || /^\/[^/]+\/[^/]+\/(?:archive|releases\/(?:download|latest\/download))\/.+\.zip$/iu.test(url.pathname)) {
      if (!/\.zip$/iu.test(url.pathname)) throw new SkillError('仅支持公开 ZIP 直链或 GitHub 仓库链接。');
      return { label: source, bytes: (await read(url, 'archive'))!, directory: undefined };
    }
    const [owner, repo, tree, ...parts] = url.pathname.replace(/\/$/u, '').slice(1).split('/').map(decodeURIComponent);
    if (!owner || !repo || !/^[\w-]+$/u.test(owner) || !/^[\w.-]+$/u.test(repo) ||
        (tree !== undefined && (tree !== 'tree' || !parts.length)) ||
        parts.some(p => !p || p === '.' || p === '..' || /[\x00-\x1f?#\\/]/u.test(p)))
      throw new SkillError('请指定 GitHub 仓库或 tree/ref/子目录。');
    const repository = `${owner}/${repo}`;
    // 从最长前缀开始解析，避免把含斜杠的分支误当目录。
    for (let i = parts.length; i >= (tree ? 1 : 0) && parts.length - i < 9; i--) {
      const ref = parts.slice(0, i).join('/') || 'HEAD';
      const json = await read(checkedUrl(`https://api.github.com/repos/${repository}/commits/${encodeURIComponent(ref)}`), 'commit');
      if (!json) continue;
      const commit: unknown = JSON.parse(json.toString('utf8'));
      if (!checkSchema(Commit, commit)) throw new SkillError('GitHub 未返回有效的提交 SHA。');
      const directory = parts.slice(i).join('/');
      const bytes = await read(checkedUrl(`https://codeload.github.com/${repository}/zip/${commit.sha}`), 'archive');
      return { label: `github.com/${repository} · ref ${ref} · SHA ${commit.sha} · /${directory}`, directory, bytes: bytes! };
    }
    throw new SkillError('找不到公开 GitHub 仓库或指定 ref。');
  }
  // 系统 DNS 查询不可取消；超时立即结束等待，迟到的解析结果不会发起连接。
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new SkillError('Skill 下载已停止或超时。'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([run(), cancelled]); }
  catch (error) {
    if (error instanceof SkillError) throw error;
    throw new SkillError('Skill 下载失败或链接无效。');
  } finally { signal.removeEventListener('abort', abort!); }
}
