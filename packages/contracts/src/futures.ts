import type { SourceMeta } from './types';

/**
 * 股指期货多空持仓。
 *
 * 口径来自中金所每日披露：
 * - 行情与总持仓：中金所日行情 CSV（收盘后更新）；
 * - 前 20 会员多空：中金所成交持仓排名 CSV（日终口径）；
 * - 基差：期货收盘 / 现货指数收盘 - 1。
 *
 * 只描述当前持仓结构与近期变化，不合成「多空信号」：
 * 会员持仓是多空两套独立排名，不能逐会员配对；基差在风险雷达 M0.5
 * 里也已被证明对波动没有增量，因此这里不做预测。
 */
export const FUTURES_MODEL_VERSION = 'index-futures-v1';

/** 首次访问时回填的交易日数 */
export const FUTURES_BACKFILL_DAYS = 20;

/** 落盘保留上限（供 60 日趋势使用） */
export const FUTURES_HISTORY_LIMIT = 120;

export type FuturesProductKey = 'IF' | 'IH' | 'IC' | 'IM';

export interface FuturesProductMeta {
  name: string;
  spotCode: string;
  spotName: string;
  /** 合约乘数：IF/IH 300，IC/IM 200 */
  multiplier: number;
}

export const FUTURES_PRODUCT_META: Record<FuturesProductKey, FuturesProductMeta> = {
  IF: { name: '沪深300', spotCode: 'sh000300', spotName: '沪深300', multiplier: 300 },
  IH: { name: '上证50', spotCode: 'sh000016', spotName: '上证50', multiplier: 300 },
  IC: { name: '中证500', spotCode: 'sh000905', spotName: '中证500', multiplier: 200 },
  IM: { name: '中证1000', spotCode: 'sh000852', spotName: '中证1000', multiplier: 200 },
};

export const FUTURES_PRODUCT_KEYS: FuturesProductKey[] = ['IF', 'IH', 'IC', 'IM'];

export interface FuturesQuoteSnapshot {
  contract: string;
  last: number | null;
  prevClose: number | null;
  changePct: number | null;
  volume: number | null;
  openInterest: number | null;
  oiChange: number | null;
  quoteDate: string | null;
  quoteTime: string | null;
  /** true 表示行情日期为当前交易日（盘中或当日收盘） */
  live: boolean;
}

export interface FuturesPositionSnapshot {
  /** 会员持仓披露日 */
  date: string;
  contract: string;
  /** 前 20 会员持买单量合计（手） */
  longOi: number | null;
  /** 前 20 会员持卖单量合计（手） */
  shortOi: number | null;
  /** 空 - 多；正值为净空，负值为净多 */
  netShort: number | null;
  longChange: number | null;
  shortChange: number | null;
  netShortChange: number | null;
  /** 多单 / 空单 */
  longShortRatio: number | null;
}

export interface FuturesBasisSnapshot {
  spot: number | null;
  future: number | null;
  /** 期货 - 现货（点） */
  basis: number | null;
  /** 基差率 = (期货 / 现货 - 1) × 100，负值为贴水 */
  basisPct: number | null;
  /** 年化基差率 = 基差率 × 365 / 距到期天数 */
  annualizedPct: number | null;
  daysToExpiry: number | null;
  asOf: string | null;
}

export interface FuturesSeat {
  rank: number;
  member: string;
  oi: number;
  change: number;
}

export interface FuturesSeats {
  contract: string;
  /** 多头榜（按持买单量排序） */
  long: FuturesSeat[];
  /** 空头榜（按持卖单量排序） */
  short: FuturesSeat[];
}

export interface FuturesTrendPoint {
  date: string;
  contract: string | null;
  longOi: number | null;
  shortOi: number | null;
  netShort: number | null;
  openInterest: number | null;
  volume: number | null;
  basisPct: number | null;
}

export interface FuturesProduct {
  key: FuturesProductKey;
  name: string;
  spotCode: string;
  spotName: string;
  quote: FuturesQuoteSnapshot;
  position: FuturesPositionSnapshot | null;
  basis: FuturesBasisSnapshot | null;
  /** 近 60 个交易日的落盘轨迹（首次只有回填的 20 日） */
  trend: FuturesTrendPoint[];
  seats: FuturesSeats | null;
}

export interface FuturesContractRow {
  contract: string;
  product: FuturesProductKey;
  productName: string;
  month: string;
  main: boolean;
  last: number;
  changePct: number | null;
  volume: number;
  openInterest: number;
  oiChange: number | null;
  basisPct: number | null;
  annualizedPct: number | null;
  daysToExpiry: number | null;
}

export interface FuturesHistoryStatus {
  requestedDays: number;
  availableDays: number;
  /** 首次回填在后台进行；前端可据此提示并稍后刷新 */
  backfilling: boolean;
  note: string;
}

export interface FuturesPayload {
  version: string;
  generatedAt: string;
  /** 行情与持仓的最新数据日（YYYY-MM-DD） */
  tradeDate: string | null;
  products: FuturesProduct[];
  contracts: FuturesContractRow[];
  history: FuturesHistoryStatus;
  caveats: string[];
  source: SourceMeta;
}

export const FUTURES_CAVEATS: string[] = [
  '「前 20 会员」是交易所公布的席位排名口径，不等于全市场多空；多头榜与空头榜各自独立排名，不能逐会员配对。',
  'IF / IH 合约乘数为 300，IC / IM 为 200；不同品种的持仓手数不可直接相加，页面只分别展示。',
  '会员多空持仓为日终披露，盘中行情实时但持仓不更新；两者日期不一致时会显式标注。',
  '前 20 榜单的成员每天可能进出，逐会员增减之和与榜单合计差会不一致；页面统一使用相邻两日合计差。',
  '主连合约在换月附近会出现持仓与基差跳变，趋势图只描述已落盘数值，不做平滑或补值。',
  '基差在风险雷达 M0.5 中没有通过增量检验（四配对 ΔAUC 均为负），本页不输出多空信号，也不进入风险评分。',
  '首次访问会回填最近 20 个交易日的会员持仓；历史不足时以实际样本天数展示，不伪造缺失日期。',
];
