import type {
  CyclePayload,
  FlowPayload,
  FuturesPayload,
  MainlinePayload,
  MarketOverview,
  MarketTape,
  RiskPayload,
  SearchItem,
  StockPayload,
  StockSummary,
  UniversePayload,
} from '@am/contracts';

/**
 * 数据渠道契约。
 *
 * 新增渠道（Tushare / Wind / 聚宽 / 自建行情网关）时，只需实现该接口，
 * 并在 MarketService 中注册；上层路由与前端完全无感。
 * 渠道可以只实现自己支持的粒度，未实现的粒度回落到上一个渠道。
 */
export interface MarketDataProvider {
  readonly id: string;
  readonly label: string;

  getOverview(): Promise<MarketOverview>;
  getTape(): Promise<MarketTape>;
  getFlow(): Promise<FlowPayload>;
  getMainlines(): Promise<MainlinePayload>;
  getStockList(): Promise<StockSummary[]>;
  getStock(code: string): Promise<StockPayload | null>;
  getCycle(): Promise<CyclePayload>;
  getUniverse(): Promise<UniversePayload>;
  getRisk(): Promise<RiskPayload>;
  getFutures(): Promise<FuturesPayload>;
  search(keyword: string): Promise<SearchItem[]>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
    /** 机器可读的原因，例如 STOCK_NOT_FOUND / DATA_STALE / DATA_UNAVAILABLE */
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
