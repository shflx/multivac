import { registerHooks } from 'node:module';

// 只在单独启动的测试服务里模拟可选绑定缺失。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node-pty' || specifier.startsWith('node-pty/')) {
      throw Object.assign(new Error('测试环境未安装终端组件。'), { code: 'MODULE_NOT_FOUND' });
    }
    return next(specifier, context);
  },
});
