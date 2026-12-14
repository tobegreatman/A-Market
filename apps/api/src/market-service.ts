import type { MarketDataProvider } from './providers/types';
import { ProviderError } from './providers/types';

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

/**
 * 行情服务层：渠道编排 + TTL 缓存 + 统一错误语义。
 * 未来接入多渠道路由（实时优先、收盘快照兜底）时，只需在这里扩展。
 */
export class MarketService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly provider: MarketDataProvider,
    private readonly ttlMs = 30_000,
  ) {}

  get providerLabel() {
    return this.provider.label;
  }

  get providerId() {
    return this.provider.id;
  }

  private async cached<T>(key: string, loader: () => Promise<T>, ttl = this.ttlMs): Promise<T> {
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > now) return hit.value as T;
    const value = await loader();
    // 演示回落只短缓存：上游恢复后尽快换回真实数据，避免切换页面时长时间停留在演示态
    const mode = (value as { source?: { mode?: string } } | null)?.source?.mode;
    const effectiveTtl = mode === 'demo' ? Math.min(ttl, 3_000) : ttl;
    this.cache.set(key, { expiresAt: Date.now() + effectiveTtl, value });
    return value;
  }

  getOverview() {
    return this.cached('overview', () => this.provider.getOverview(), 15_000);
  }

  /** 顶部行情带：高频轮询入口，服务层只做短合并，实际上游由 provider 缓存控制 */
  getTape() {
    return this.cached('tape', () => this.provider.getTape(), 3_000);
  }

  getFlow() {
    // payload 本身包含全部周期，缓存一份即可，避免 ?period= 把同一份数据拆成多份
    return this.cached('flow', () => this.provider.getFlow(), 60_000);
  }

  getMainlines() {
    return this.cached('mainlines', () => this.provider.getMainlines(), 2 * 60_000);
  }

  getStockList() {
    return this.cached('stock-list', () => this.provider.getStockList(), 60_000);
  }

  async getStock(code: string) {
    const stock = await this.cached(`stock:${code}`, () => this.provider.getStock(code), 30_000);
    if (!stock) throw new ProviderError(`未找到股票 ${code}`, 404, 'STOCK_NOT_FOUND');
    return stock;
  }

  getCycle() {
    return this.cached('cycle', () => this.provider.getCycle(), 5 * 60_000);
  }

  getUniverse() {
    return this.cached('universe', () => this.provider.getUniverse(), 10 * 60_000);
  }

  getRisk() {
    return this.cached('risk', () => this.provider.getRisk(), 60_000);
  }

  getFutures() {
    return this.cached('futures', () => this.provider.getFutures(), 20_000);
  }

  search(keyword: string) {
    return this.cached(`search:${keyword}`, () => this.provider.search(keyword), 10_000);
  }
}
