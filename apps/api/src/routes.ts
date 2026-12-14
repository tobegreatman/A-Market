import type { FastifyInstance } from 'fastify';
import type { MarketService } from './market-service';
import { ProviderError } from './providers/types';

export async function registerRoutes(app: FastifyInstance, market: MarketService) {
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-data-provider', market.providerId);
    if (request.url.startsWith('/api/')) {
      // 所有接口都不允许浏览器缓存：否则一次演示回落或旧报价会被本地缓存，
      // 切页/切标的时仍看到旧数据。服务端已有 10~60s TTL，重复请求不会打到上游。
      reply.header('cache-control', 'no-store');
    }
  });

  app.get('/api/health', async () => ({
    ok: true,
    version: '0.1.0',
    provider: { id: market.providerId, label: market.providerLabel },
    uptime: Math.round(process.uptime()),
    time: new Date().toISOString(),
  }));

  app.get('/api/market/overview', async () => market.getOverview());
  app.get('/api/market/tape', async () => market.getTape());

  app.get('/api/flow', async () => market.getFlow());

  app.get('/api/mainlines', async () => market.getMainlines());

  app.get('/api/stocks', async () => market.getStockList());

  app.get<{ Params: { code: string } }>('/api/stocks/:code', async (request) => {
    const code = request.params.code.replace(/\D/g, '');
    if (code.length !== 6) throw new ProviderError('股票代码需为 6 位数字', 400);
    return market.getStock(code);
  });

  app.get('/api/cycle', async () => market.getCycle());

  app.get('/api/universe', async () => market.getUniverse());

  app.get('/api/risk', async () => market.getRisk());

  app.get('/api/futures', async () => market.getFutures());

  app.get<{ Querystring: { q?: string } }>('/api/search', async (request) => {
    const keyword = (request.query.q ?? '').slice(0, 40);
    const items = await market.search(keyword);
    return { keyword, items };
  });
}
