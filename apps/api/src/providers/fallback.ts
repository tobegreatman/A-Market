import type { StockPayload } from '@am/contracts';
import type { MarketDataProvider } from './types';
import { ProviderError } from './types';

interface Sourced {
  source?: { note?: string };
}

/** 给回放的历史结果追加口径说明，避免被误读为刚抓取的实时快照。 */
function withStaleNote<T>(value: T): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (!('source' in value)) return value;
  const payload = value as Sourced;
  if (!payload.source) return value;
  const note = payload.source.note?.trim();
  return {
    ...(value as object),
    source: {
      ...payload.source,
      note: note ? `${note} · 上游暂时不可用，展示最近一次成功数据` : '上游暂时不可用，展示最近一次成功数据',
    },
  } as T;
}

/** 回落演示时把上游失败原因写进 source.note，避免“演示数据”被当成实时快照。 */
function withDemoNote<T>(value: T, reason: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (!('source' in value)) return value;
  const payload = value as Sourced;
  if (!payload.source) return value;
  const short = reason.length > 120 ? `${reason.slice(0, 120)}…` : reason;
  const note = payload.source.note?.trim();
  return {
    ...(value as object),
    source: {
      ...payload.source,
      note: note
        ? `实时数据不可用（${short}） · ${note}`
        : `实时数据不可用（${short}），当前展示本地演示快照`,
    },
  } as T;
}

/**
 * 自动降级渠道：优先实时数据，单个方法失败时先回放最近一次成功结果，
 * 从未成功过才回落到演示快照。
 * 回落是逐方法的，前端会通过 payload.source.mode 明确看到“演示数据”。
 */
export class FallbackProvider implements MarketDataProvider {
  readonly id = 'auto';
  readonly label = '实时行情 · 自动降级';

  /** 每个方法最近一次成功结果：短暂超时不再直接掉到演示数据 */
  private readonly lastGood = new Map<string, unknown>();

  constructor(
    private readonly live: MarketDataProvider,
    private readonly demo: MarketDataProvider,
  ) {}

  private async attempt<T>(name: string, primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      const value = await primary();
      this.lastGood.set(name, value);
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cached = this.lastGood.get(name) as T | undefined;
      if (cached !== undefined) {
        console.warn(`[provider] ${name} 实时数据失败，回放最近一次成功数据：${message}`);
        return withStaleNote(cached);
      }
      console.warn(`[provider] ${name} 实时数据失败，回落演示数据：${message}`);
      return withDemoNote(await fallback(), message);
    }
  }

  getOverview() {
    return this.attempt('overview', () => this.live.getOverview(), () => this.demo.getOverview());
  }

  getTape() {
    return this.attempt('tape', () => this.live.getTape(), () => this.demo.getTape());
  }

  getFlow() {
    return this.attempt('flow', () => this.live.getFlow(), () => this.demo.getFlow());
  }

  getMainlines() {
    return this.attempt('mainlines', () => this.live.getMainlines(), () => this.demo.getMainlines());
  }

  getStockList() {
    return this.attempt('stock-list', () => this.live.getStockList(), () => this.demo.getStockList());
  }

  /**
   * 个股失败语义：
   * - 实时返回 null：股票不存在，保持 404；
   * - 实时抛错且有最近成功数据：回放并标注；
   * - 有演示快照：回落演示；
   * - 否则把上游错误原样抛出，避免把“数据不可用”误报成“未找到股票”。
   */
  async getStock(code: string) {
    const key = `stock:${code}`;
    try {
      const value = await this.live.getStock(code);
      this.lastGood.set(key, value);
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cached = this.lastGood.get(key) as StockPayload | null | undefined;
      if (cached !== undefined) {
        if (cached === null) return null;
        console.warn(`[provider] ${key} 实时数据失败，回放最近一次成功数据：${message}`);
        return withStaleNote(cached);
      }
      console.warn(`[provider] ${key} 实时数据失败，尝试演示数据：${message}`);
      const demo = await this.demo.getStock(code);
      if (demo) return withDemoNote(demo, message);
      throw error instanceof ProviderError
        ? error
        : new ProviderError(message, 502, 'DATA_UNAVAILABLE');
    }
  }

  getCycle() {
    return this.attempt('cycle', () => this.live.getCycle(), () => this.demo.getCycle());
  }

  getUniverse() {
    return this.attempt('universe', () => this.live.getUniverse(), () => this.demo.getUniverse());
  }

  getRisk() {
    return this.attempt('risk', () => this.live.getRisk(), () => this.demo.getRisk());
  }

  getFutures() {
    return this.attempt('futures', () => this.live.getFutures(), () => this.demo.getFutures());
  }

  search(keyword: string) {
    return this.attempt('search', () => this.live.search(keyword), () => this.demo.search(keyword));
  }
}
