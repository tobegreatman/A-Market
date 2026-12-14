import {
  buildMockDataset,
  type CyclePayload,
  type FlowPayload,
  type FuturesPayload,
  type MainlinePayload,
  type MarketOverview,
  type MarketTape,
  type RiskPayload,
  type SearchItem,
  type StockPayload,
  type StockSummary,
  type UniversePayload,
} from '@am/contracts';

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api';
const TIMEOUT = 15000;

const local = () => buildMockDataset();

/** 服务端已明确返回的业务错误；与网络不可达区分，避免用演示数据掩盖真实原因 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function getJson<T>(path: string, timeout = TIMEOUT): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      let message = `行情服务返回 ${response.status}`;
      let reason: string | undefined;
      try {
        const body = (await response.json()) as { error?: { message?: string; reason?: string } };
        if (body?.error?.message) message = body.error.message;
        reason = body?.error?.reason;
      } catch {
        // 非 JSON 错误体保持默认文案
      }
      throw new ApiError(message, response.status, reason);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function withFallback<T>(path: string, fallback: () => T): Promise<T> {
  try {
    return await getJson<T>(path);
  } catch {
    return fallback();
  }
}

export function searchLocal(keyword: string): SearchItem[] {
  const q = keyword.trim().toLowerCase();
  const all = local().search;
  if (!q) return all.slice(0, 8);
  return all.filter((item) => `${item.label} ${item.sub}`.toLowerCase().includes(q)).slice(0, 12);
}

export const api = {
  overview: async (): Promise<MarketOverview> => {
    try {
      return await getJson<MarketOverview>('/market/overview');
    } catch (error) {
      // 服务端已明确报错（5xx/503/数据不可用）时展示错误态；仅网络不可达回落演示
      if (error instanceof ApiError) throw error;
      return local().overview;
    }
  },
  tape: () =>
    withFallback<MarketTape>('/market/tape', () => {
      const overview = local().overview;
      return {
        asOf: overview.asOf,
        time: '15:00',
        session: overview.session,
        sessionLabel: overview.sessionLabel,
        indices: overview.indices,
        breadth: {
          up: overview.breadth.up,
          down: overview.breadth.down,
          turnover: overview.breadth.turnover,
        },
        source: overview.source,
      };
    }),
  flow: () => withFallback<FlowPayload>('/flow', () => local().flow),
  mainlines: () => withFallback<MainlinePayload>('/mainlines', () => local().mainlines),
  stockList: () => withFallback<StockSummary[]>('/stocks', () => local().stockList),
  stock: async (code: string): Promise<StockPayload> => {
    try {
      return await getJson<StockPayload>(`/stocks/${code}`);
    } catch (error) {
      if (error instanceof ApiError) {
        // 服务端已给出明确语义（不存在/过期/暂不可用），不再用本地演示数据掩盖
        if (error.status === 404) {
          throw new ApiError(`未找到股票 ${code}，请从上方切换其他标的。`, 404, error.reason);
        }
        throw error;
      }
      // 仅在接口不可达（网络中断/超时）时回落到本地演示数据
      const stock = local().stocks[code];
      if (stock) return stock;
      throw new Error('行情服务暂时不可用，请稍后重试。');
    }
  },
  cycle: () => withFallback<CyclePayload>('/cycle', () => local().cycle),
  universe: () => withFallback<UniversePayload>('/universe', () => local().universe),
  risk: () => getJson<RiskPayload>('/risk', 25000),
  futures: () => getJson<FuturesPayload>('/futures', 35000),
  search: async (keyword: string): Promise<SearchItem[]> => {
    try {
      const payload = await getJson<{ items: SearchItem[] }>(`/search?q=${encodeURIComponent(keyword)}`, 2500);
      return payload.items;
    } catch {
      return searchLocal(keyword);
    }
  },
  health: async (): Promise<boolean> => {
    try {
      await getJson<{ ok: boolean }>('/health', 1600);
      return true;
    } catch {
      return false;
    }
  },
};
