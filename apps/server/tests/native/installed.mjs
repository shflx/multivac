import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// 用安装目录里的 runtime/bin/node 执行。试装机只需源码中的验收文件，无需 npm 或 tsx。
const resources = resolve(dirname(process.execPath), '../..');
const dist = join(resources, 'service', 'apps', 'server', 'dist');
if (!existsSync(join(resources, 'app.asar')) || !existsSync(join(dist, 'main.js'))) {
  throw new Error('请使用 Multivac 安装包自带的 Node.js 运行安装验收。');
}
const tests = [new URL('./acceptance.ts', import.meta.url)];
if (process.platform === 'win32') tests.push(new URL('../platform-storage.test.ts', import.meta.url));

// 仅将验收文件的源码入口指向随包编译结果。服务内部的依赖和本机模块按安装目录正常解析。
const source = new URL('../../src/', import.meta.url);
const built = pathToFileURL(dist + sep);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('../') && tests.some(test => test.href === context.parentURL)) {
      const url = new URL(specifier, context.parentURL);
      if (url.href.startsWith(source.href)) {
        return nextResolve(new URL(url.href.slice(source.href.length), built).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

try {
  process.env.PI_OFFLINE = '1';
  for (const entry of tests) await import(entry.href);
} finally {
  hooks.deregister();
}
