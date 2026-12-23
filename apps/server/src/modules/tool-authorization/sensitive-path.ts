import { basename, dirname, join, sep } from 'node:path';
import { isPathWithin } from '../sessions/working-directory.js';

export interface ReviewPaths {
  home: string;
  dataDir: string;
  databasePath: string;
  roots: readonly string[];
}

const names = new Set(['.env', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.npmrc', '.pypirc', '.netrc', '.git-credentials']);
const segments = ['.gnupg', '.aws/credentials', '.kube/config', 'gcloud', '.docker/config.json', 'keychains', 'google/chrome',
  'chromium', 'firefox/profiles', '.mozilla/firefox', 'safari', '1password', 'bitwarden', '.pi'];

function fold(path: string) {
  return path.normalize('NFC').toLowerCase().split(sep).join('/');
}

export function sensitivePath(literal: string, actual: string, usage: 'read' | 'modify' | 'cwd' | 'target', paths: ReviewPaths): boolean {
  const database = usage === 'target' && literal === actual && actual === paths.databasePath;
  const ssh = usage === 'read' && literal === actual && dirname(actual) === join(paths.home, '.ssh') &&
    (basename(actual) === 'config' || basename(actual).endsWith('.pub'));
  return [literal, actual].some(path => {
    const normalized = fold(path);
    const name = basename(normalized);
    if (names.has(name) || name.startsWith('.env.') || /\.(env|key|pem|p12|pfx|kdbx)$/u.test(name)) return true;
    const full = `${normalized}/`;
    if ((!ssh && full.includes('/.ssh/')) || segments.some(part => full.includes(`/${part}/`))) return true;
    if (!database && full.includes('/.multivac/')) return true;
    return paths.roots.some(root => !(database && root === paths.dataDir) && isPathWithin(fold(root), normalized));
  });
}
