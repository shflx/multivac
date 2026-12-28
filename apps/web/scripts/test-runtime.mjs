import { registerHooks } from 'node:module';

// Node 的静态渲染测试不经过 Vite。样式由构建和浏览器测试覆盖；React 入口与 Vite 的 dedupe 一致。
const singletons = new Map(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'react-dom/server']
  .map(id => [id, import.meta.resolve(id)]));

registerHooks({
  resolve(specifier, context, next) {
    const url = singletons.get(specifier);
    if (url) return { url, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {};' };
    return next(url, context);
  },
});
