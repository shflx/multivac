import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32' && process.arch === 'x64') {
  const source = fileURLToPath(new URL('../apps/server/native/windows/', import.meta.url));
  const files = readdirSync(source).filter(file => file.endsWith('.cs')).sort().map(file => join(source, file));
  const output = join(source, 'dist', 'multivac-host.exe');
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) throw new Error('无法确定 Windows 系统目录。');
  const compiler = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!existsSync(compiler)) throw new Error('Windows 需要系统 .NET Framework 4.8 的 x64 C# 编译器。');
  if (!existsSync(output) || [...files, fileURLToPath(import.meta.url)].some(file => statSync(file).mtimeMs > statSync(output).mtimeMs)) {
    mkdirSync(join(source, 'dist'), { recursive: true });
    const pending = `${output}.${process.pid}.exe`;
    execFileSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/codepage:65001',
      '/r:System.Web.Extensions.dll', `/out:${pending}`, ...files], { cwd: source, stdio: 'inherit', windowsHide: true });
    renameSync(pending, output);
  }
}
