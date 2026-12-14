import Fastify from 'fastify';
import cors from '@fastify/cors';
import { MarketService } from './market-service';
import { DemoProvider } from './providers/demo';
import { FallbackProvider } from './providers/fallback';
import { LiveProvider } from './providers/live';
import { ProviderError } from './providers/types';
import { registerRoutes } from './routes';

const PORT = Number(process.env.PORT ?? 3666);
const HOST = process.env.HOST ?? '0.0.0.0';

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
});

/**
 * MARKET_DATA_PROVIDER:
 * - auto（默认）：实时优先，逐方法失败时回落演示数据
 * - live：只用实时数据，失败直接报错
 * - demo：只用演示快照，便于离线开发与视觉回归
 */
const mode = (process.env.MARKET_DATA_PROVIDER ?? 'auto').toLowerCase();
const demoProvider = new DemoProvider();
const liveProvider = new LiveProvider();
const provider =
  mode === 'demo'
    ? demoProvider
    : mode === 'live'
      ? liveProvider
      : new FallbackProvider(liveProvider, demoProvider);

const market = new MarketService(provider);

await app.register(cors, { origin: true });

await registerRoutes(app, market);

app.setErrorHandler((error, request, reply) => {
  if (error instanceof ProviderError) {
    reply
      .status(error.statusCode)
      .send({ error: { code: error.statusCode, reason: error.reason, message: error.message } });
    return;
  }
  request.log.error(error);
  reply.status(500).send({ error: { code: 500, reason: 'INTERNAL_ERROR', message: '服务内部错误' } });
});

app.setNotFoundHandler((request, reply) => {
  reply
    .status(404)
    .send({ error: { code: 404, reason: 'ROUTE_NOT_FOUND', message: `未找到接口 ${request.method} ${request.url}` } });
});

const shutdown = async (signal: string) => {
  app.log.info(`收到 ${signal}，正在关闭服务`);
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

function shanghaiStamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    weekday: pick('weekday'),
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    minutes: Number(pick('hour')) * 60 + Number(pick('minute')),
  };
}

try {
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`A-Market API 已启动 · 数据渠道: ${market.providerLabel} · 模式: ${mode}`);

  // 每个交易日 16:10 落盘一次风险快照；页面访问时也会写入/覆盖同一数据日。
  let lastRiskSnapshot = '';
  const riskTimer = setInterval(() => {
    if (mode === 'demo') return;
    const stamp = shanghaiStamp();
    if (!['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(stamp.weekday)) return;
    if (stamp.minutes < 16 * 60 + 10) return;
    if (lastRiskSnapshot === stamp.date) return;
    lastRiskSnapshot = stamp.date;
    void market
      .getRisk()
      .then(() => app.log.info(`[risk] ${stamp.date} 日终快照已落盘`))
      .catch((error) => app.log.warn({ err: error }, '[risk] 日终快照落盘失败'));
    // 期指会员持仓同样只在日终披露，收盘后落盘一天，供趋势逐日累加
    void market
      .getFutures()
      .then(() => app.log.info(`[futures] ${stamp.date} 期指持仓快照已落盘`))
      .catch((error) => app.log.warn({ err: error }, '[futures] 期指持仓快照落盘失败'));
  }, 10 * 60_000);
  riskTimer.unref();
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
