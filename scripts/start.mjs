// 启动器只提供缺省值，用户显式关闭远程访问时必须保留。
process.env.MULTIVAC_REMOTE_ENABLED ??= '1';
process.argv.splice(2, 0, '--mode=production');
await import('../apps/server/dist/main.js');
