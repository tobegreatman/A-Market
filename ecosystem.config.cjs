const path = require('node:path');

const root = __dirname;

/**
 * PM2 生产启动配置
 *
 * 使用方式：
 *   npm run pm2:start    构建前端并以 PM2 拉起 api(3666) + web(8888)
 *   npm run pm2:restart  重启
 *   npm run pm2:stop     停止
 *   npm run pm2:delete   移除
 *   npm run pm2:logs     查看日志
 *
 * 开发模式仍使用 npm run dev（支持 HMR）。
 */
module.exports = {
  apps: [
    {
      name: 'am-api',
      cwd: path.join(root, 'apps', 'api'),
      script: 'src/index.ts',
      interpreter: 'node',
      // 直接用 node --import tsx 运行，避免 tsx CLI 派生子进程弹出 node.exe 窗口
      node_args: ['--import', 'tsx'],
      env: {
        NODE_ENV: 'production',
        HOST: '0.0.0.0',
        PORT: '3666',
        MARKET_DATA_PROVIDER: 'auto',
        LOG_LEVEL: 'info',
      },
      autorestart: true,
      max_memory_restart: '512M',
      exp_backoff_restart_delay: 2000,
      time: true,
    },
    {
      name: 'am-web',
      cwd: path.join(root, 'apps', 'web'),
      script: path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
      args: 'preview',
      interpreter: 'node',
      env: {
        NODE_ENV: 'production',
      },
      autorestart: true,
      max_memory_restart: '256M',
      exp_backoff_restart_delay: 2000,
      time: true,
    },
  ],
};
