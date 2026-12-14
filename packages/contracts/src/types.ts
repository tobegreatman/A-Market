/**
 * 跨端共享的数据契约。
 * web 与 api 只依赖这里的类型，数据渠道（provider）负责把外部数据映射为这些结构。
 */

export type DataMode = 'live' | 'demo' | 'mixed';

export interface SourceMeta {
  /** 数据渠道名称，例如 "东方财富" / "演示数据" */
  provider: string;
  mode: DataMode;
  /** ISO 时间戳 */
  asOf: string;
  note?: string;
  /** 自定义徽标文案；缺省时按 mode 映射（演示数据 / 实时行情 / 混合数据源） */
  label?: string;
}

export type Tone = 'up' | 'down' | 'flat';
export type SessionState = 'pre' | 'open' | 'break' | 'closed';

/* ---------------------------------- 盘面 ---------------------------------- */

export interface IndexQuote {
  code: string;
  name: string;
  value: number;
  change: number;
  changePct: number;
  prevClose: number;
  amount: number;
  spark: number[];
}

/** 情绪温度的一个分项：今日读数 + 历史分位 + 权重 */
export interface SentimentFactor {
  key: string;
  label: string;
  /** 今日读数 */
  value: number;
  unit: string;
  digits: number;
  /** 权重 0-1，六项合计为 1 */
  weight: number;
  /** 252 日分位 0-100 */
  percentile: number;
  /** 分位 × 权重 */
  contribution: number;
  /** 历史中位数与四分位，用于核对分位是否合理 */
  historyMedian: number;
  historyP25: number;
  historyP75: number;
  /** 分项口径 */
  formula: string;
  /** 今日读数是否可用；不可用时不计入加权，前端显示占位符 */
  available: boolean;
}

export interface SentimentReading {
  version: string;
  /** 分位窗口（交易日） */
  window: number;
  /** 加权综合分，保留 1 位小数 */
  score: number;
  /** 取整后的温度，用于展示与分档 */
  temperature: number;
  /** 冰点 / 偏弱 / 中性 / 偏强 / 过热 */
  emotion: string;
  /** 分位基准来源：synthetic=内置模拟样本，real=真实历史 */
  historyMode: 'synthetic' | 'real';
  factors: SentimentFactor[];
  basis: string;
  caveat: string;
}

export interface MarketBreadth {
  up: number;
  down: number;
  flat: number;
  limitUp: number;
  limitDown: number;
  broken: number;
  /** 沪深A股成交额，亿元（不含北交所） */
  turnover: number;
  /** 上一交易日成交额，亿元；turnoverBasis=unavailable 时为 0，不得当作真实值 */
  prevTurnover: number;
  /** 前 5 个交易日日均成交额，亿元（不含今日）；unavailable 时为 0 */
  turnoverMa5: number;
  /** 成交额同比的口径：index-proxy=按沪深指数日K量能估算；unavailable=日K不足，同比暂缺 */
  turnoverBasis: 'index-proxy' | 'unavailable';
  /** 是否由指数日K量能估算（非交易所原始成交额） */
  turnoverEstimated: boolean;
  /** 涨停池/炸板池对应交易日 yyyy-MM-dd；与 asOf 不同即盘前上一交易日 */
  poolDate?: string;
  /** 最高连板数 */
  maxBoard: number;
  /** 昨日涨停股今日平均涨幅，% */
  premium: number;
  /** 6 分项分位模型 */
  sentiment: SentimentReading;
  /** 情绪温度 0-100，等于 sentiment.temperature */
  temperature: number;
  /** 情绪区间标签，等于 sentiment.emotion */
  emotion: string;
}

/** 涨跌分布的语义分组：跌停 / 下跌 / 平盘 / 上涨 / 涨停 */
export type DistributionKind = 'limitDown' | 'down' | 'flat' | 'up' | 'limitUp';

export interface DistributionBucket {
  label: string;
  count: number;
  /** 语义分组；前端按该字段着色与求和，不再依赖数组下标 */
  kind: DistributionKind;
  /** 柱体色调：limitUp/up=up，limitDown/down=down，flat=flat */
  tone: Tone;
}

export interface IntradayPoint {
  t: string;
  price: number;
  avg: number;
  /** 该分钟成交量；各渠道单位可能不同，前端只用于相对高度 */
  volume: number;
}

export interface SectorSnapshot {
  name: string;
  changePct: number;
  /** 主力净流入，亿元 */
  netInflow: number;
  /** 成交额，亿元 */
  turnover: number;
  leader: string;
  leaderPct: number;
}

export interface LadderGroup {
  level: string;
  stocks: string[];
}

export interface CapitalSplit {
  superLarge: number;
  large: number;
  medium: number;
  small: number;
}

/** 结构速读的语义分组，前端据此决定跳转，不再按下标硬绑 */
export type MarketInsightId = 'sector' | 'breadth' | 'turnover' | 'sentiment';

export interface MarketInsight {
  id: MarketInsightId;
  text: string;
  /** 该条结论对应的延伸页面 */
  href: string;
}

export interface MarketOverview {
  asOf: string;
  session: SessionState;
  sessionLabel: string;
  indices: IndexQuote[];
  breadth: MarketBreadth;
  distribution: DistributionBucket[];
  intraday: {
    index: string;
    prevClose: number;
    /** 分时数据所属交易日 yyyy-MM-dd；与 asOf 不同表示展示上一交易日分时 */
    date?: string;
    points: IntradayPoint[];
  };
  sectors: SectorSnapshot[];
  ladders: LadderGroup[];
  insights: MarketInsight[];
  /** 行业面板实际来源：eastmoney=东财真实四档，sina=新浪回退，missing=两者均不可用 */
  sectorBasis?: 'eastmoney' | 'sina' | 'missing';
  /** 行业数据快照时间（ISO）；盘前或回退磁盘快照时早于 asOf */
  sectorAsOf?: string;
  /** 本次响应中因上游失败而降级的分区，例如 ['行业', '资金水位'] */
  degraded?: string[];
  source: SourceMeta;
}

/** 顶部行情带：轻量快照，供高频轮询，避免拉取完整 overview */
export interface MarketTape {
  asOf: string;
  /** 行情时间 HH:mm */
  time: string;
  session: SessionState;
  sessionLabel: string;
  indices: IndexQuote[];
  breadth: {
    up: number;
    down: number;
    turnover: number;
  };
  source: SourceMeta;
}

/* --------------------------------- 资金流 --------------------------------- */

export type FlowPeriodKey = '1d' | '5d' | '10d' | '20d';

export interface IndustryFlowRow {
  name: string;
  changePct: number;
  /** 主力净流入，亿元 */
  mainNet: number;
  superNet: number;
  largeNet: number;
  /** 区间累计净流入，亿元；历史未就绪时为 null（前端显示不可用） */
  mainNetRange: number | null;
  /** 主力净流入 / 成交额 */
  ratio: number;
  turnover: number;
  leader: string;
  leaderPct: number;
}

export interface FlowPeriod {
  key: FlowPeriodKey;
  label: string;
  totalMainNet: number;
  totalSuperNet: number;
  upCount: number;
  downCount: number;
  industries: IndustryFlowRow[];
}

export interface FlowSankeyNode {
  id: string;
  name: string;
  value: number;
  kind: 'source' | 'target';
}

export interface FlowSankeyLink {
  source: string;
  target: string;
  value: number;
}

export interface FlowPayload {
  periods: FlowPeriod[];
  sankey: {
    unit: string;
    nodes: FlowSankeyNode[];
    links: FlowSankeyLink[];
  };
  capital: CapitalSplit;
  /**
   * 四档资金口径：
   * - eastmoney：东财行业四档合计，与行业表同源
   * - tencent-index：腾讯上证指数 + 深证成指四档（非全市场）
   * - demo：演示估算
   */
  capitalBasis?: 'eastmoney' | 'tencent-index' | 'demo';
  /**
   * 行业净额口径：
   * - main：主力净额 = 超大单 + 大单
   * - all：全单净额 = 主动买入 − 主动卖出（新浪行业接口不提供主力分档）
   */
  netBasis?: 'main' | 'all';
  marginBalance: number;
  /** 近 60 个交易日两融余额（RZRQYE，亿元），按日期升序；缺省表示历史不可用 */
  marginHistory?: { date: string; balance: number }[];
  northboundTurnover: number;
  /** 近 60 个交易日北向成交额（沪股通 + 深股通合计，亿元），按日期升序；成交总额，非净流入；缺省表示历史不可用 */
  northboundHistory?: { date: string; turnover: number }[];
  history: {
    dates: string[];
    /** 轨迹系列只用中性分类色：红/绿专用于涨跌方向，避免颜色被误读 */
    series: { name: string; values: number[]; tone: FlowSeriesTone }[];
  };
  /** 区间累计列的口径标签，缺省为 20日累计 */
  rangeLabel?: string;
  /** 两融/北向数据日期 yyyy-MM-dd；有值表示二者为该日真实值，缺省为演示值 */
  liquidityDate?: string;
  source: SourceMeta;
}

/** 20 日资金轨迹的系列色（中性分类色，不承载涨跌方向） */
export type FlowSeriesTone = 'brass' | 'steel' | 'clay' | 'muted';

/* --------------------------------- 市场主线 -------------------------------- */

export type ThemeStage = '萌芽' | '发酵' | '加速' | '分歧' | '退潮';

export interface ThemeLeader {
  name: string;
  code: string;
  changePct: number;
  tag?: string;
}

/** 主线评分的一个分项：原始读数 + 分项得分 + 权重 */
export interface ThemeScorePart {
  key: string;
  label: string;
  /** 原始读数 */
  value: number;
  unit: string;
  digits: number;
  /** 0-100 分项得分 */
  score: number;
  /** 权重 0-1，同组内合计为 1 */
  weight: number;
  /** score × weight */
  contribution: number;
  /** 分项口径 */
  formula: string;
  /** 计算细节，例如 5 日动量与上行占比 */
  note?: string;
}

/** 阶段判定的趋势口径：real=真实价格收益率，index=归一化强度指数（演示/无价格回退） */
export type ThemeTrendBasis = 'real' | 'index';

/** 阶段质量：limited 表示真实价格样本不足，20 日退潮结论已关闭 */
export type ThemeStageQuality = 'ok' | 'limited';

export interface ThemeModel {
  version: string;
  /** 加权分，保留 1 位小数 */
  strengthScore: number;
  crowdingScore: number;
  strengthParts: ThemeScorePart[];
  crowdingParts: ThemeScorePart[];
  /** 派生阶段 */
  stage: ThemeStage;
  /** 阶段判定依据 */
  stageReason: string;
  /** 阶段使用的趋势口径 */
  trendBasis: ThemeTrendBasis;
  /** 真实价格样本数（0 表示未提供真实价格） */
  historyDays: number;
  /** 阶段质量：样本不足时退潮结论关闭 */
  stageQuality: ThemeStageQuality;
}

export interface MarketTheme {
  id: string;
  name: string;
  alias: string;
  stage: ThemeStage;
  /** 0-100，等于 round(model.strengthScore) */
  strength: number;
  /** 0-100，等于 round(model.crowdingScore) */
  crowding: number;
  /** 成分股今日平均涨幅，% */
  changePct: number;
  /** 成分股成交额，亿元 */
  turnover: number;
  /** 成分股流通市值，亿元（当前为前 100 大流通市值成分估算） */
  floatCap: number;
  /** 主题内涨停家数 */
  limitUp: number;
  /** 成交额占全市场比重，% */
  heat: number;
  /** 净流入，亿元（新浪全单口径：流入-流出，非东财超大+大口径） */
  inflow: number;
  description: string;
  catalysts: string[];
  risk: string;
  etf: string;
  leaders: ThemeLeader[];
  /** 20 日主题强度指数（0-100），仅用于展示与强度分项；阶段判定优先使用真实价格序列 */
  spark: number[];
  model: ThemeModel;
}

export interface MainlineEvent {
  date: string;
  title: string;
  themeId: string;
  tone: Tone;
}

export interface MainlinePayload {
  themes: MarketTheme[];
  events: MainlineEvent[];
  summary: string[];
  source: SourceMeta;
}

/* --------------------------------- 个股 ---------------------------------- */

export interface StockProfile {
  code: string;
  name: string;
  exchange: 'SH' | 'SZ' | 'BJ';
  industry: string;
  price: number;
  change: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  turnoverRate: number;
  amount: number;
  marketCap: number;
  floatCap: number;
  pe: number | null;
  pb: number;
  high52: number;
  low52: number;
  tags: string[];
}

export interface Candle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
}

export interface ChipLevel {
  price: number;
  weight: number;
}

export interface FinanceRow {
  period: string;
  revenue: number;
  revenueYoy: number;
  profit: number;
  profitYoy: number;
  margin: number;
}

/** 个股扩展字段的真实来源：live=真实接入，demo=演示占位，missing=未接入 */
export type StockFieldSource = 'live' | 'demo' | 'missing';

export interface StockPayload {
  profile: StockProfile;
  candles: Candle[];
  capital: {
    main: number;
    superLarge: number;
    large: number;
    retail: number;
    history: { label: string; value: number }[];
  };
  chips: ChipLevel[];
  valuation: {
    pe: number;
    pb: number;
    /** 分位口径：pe=PE(TTM) 序列；price=收盘价序列（实盘缺少真实 PE 历史时使用） */
    percentileBasis: 'pe' | 'price';
    percentile: number | null;
    /** 与 percentileBasis 对应的序列，用于迷你走势 */
    history: number[];
    /** 同类 PE(TTM) 对照；PB 由前端单独展示，不混入 PE 比较 */
    peersMedian: { label: string; value: number }[];
  };
  finance: FinanceRow[];
  lhb: { date: string; buyer: string; amount: number }[];
  peers: { code: string; name: string; corr: number; changePct: number }[];
  /** 北向持股（亿元）；未接入真实数据时为 null，不能用 0 表示缺失 */
  northboundHolding: number | null;
  /** 分字段来源，避免演示/缺失字段被当作实时值展示 */
  provenance: {
    capital: StockFieldSource;
    finance: StockFieldSource;
    lhb: StockFieldSource;
    northbound: StockFieldSource;
  };
  source: SourceMeta;
}

export interface StockSummary {
  code: string;
  name: string;
  industry: string;
  price: number;
  changePct: number;
  marketCap: number;
}

/* --------------------------------- 经济周期 -------------------------------- */

export interface CycleIndicator {
  key: string;
  name: string;
  unit: string;
  latest: number;
  delta: number;
  percentile: number;
  stage: string;
  note: string;
  dates: string[];
  series: number[];
}

export interface CycleQuadrant {
  id: string;
  name: string;
  growth: string;
  inflation: string;
  assets: string[];
  active?: boolean;
}

/** 周期坐标的一个分项 */
export interface CycleAxisPart {
  key: string;
  label: string;
  /** 原始读数 */
  value: number;
  unit: string;
  digits: number;
  /** -1 ~ 1 的分项位置 */
  score: number;
  weight: number;
  /** score × weight */
  contribution: number;
  formula: string;
}

export interface CycleModel {
  version: string;
  /** 增长轴 -1 ~ 1 */
  growth: number;
  /** 通胀轴 -1 ~ 1 */
  inflation: number;
  growthParts: CycleAxisPart[];
  inflationParts: CycleAxisPart[];
  /** 到最近象限边界的距离，越小定位越不稳 */
  margin: number;
  phaseReason: string;
}

export interface CyclePayload {
  clock: {
    phase: string;
    /** -1 ~ 1，横向为通胀，纵向为增长 */
    x: number;
    y: number;
    note: string;
    quadrants: CycleQuadrant[];
    next: string;
    model: CycleModel;
  };
  indicators: CycleIndicator[];
  styleMatrix: { name: string; value: number; note: string }[];
  analogs: { period: string; similarity: number; note: string }[];
  credit: { stage: string; inventory: string; liquidity: string; earnings: string };
  source: SourceMeta;
}

/* --------------------------------- 知识宇宙 -------------------------------- */

export type UniverseLayer = 'macro' | 'meso' | 'micro' | 'method' | 'stock';

export interface UniverseNode {
  id: string;
  name: string;
  layer: UniverseLayer;
  /** 0-1 */
  weight: number;
  note: string;
  tags: string[];
}

export interface UniverseEdge {
  source: string;
  target: string;
  kind: 'logic' | 'supply' | 'capital' | 'method';
}

export interface KnowledgeTopic {
  id: string;
  title: string;
  kind: string;
  summary: string;
  bullets: string[];
  related: string[];
}

export interface UniversePayload {
  nodes: UniverseNode[];
  edges: UniverseEdge[];
  topics: KnowledgeTopic[];
  source: SourceMeta;
}

/* --------------------------------- 检索 ---------------------------------- */

export interface SearchItem {
  id: string;
  label: string;
  type: 'module' | 'stock' | 'theme' | 'topic';
  sub: string;
  href: string;
}

/* --------------------------------- 汇总 ---------------------------------- */

export interface MockDataset {
  overview: MarketOverview;
  flow: FlowPayload;
  mainlines: MainlinePayload;
  stockList: StockSummary[];
  stocks: Record<string, StockPayload>;
  cycle: CyclePayload;
  universe: UniversePayload;
  search: SearchItem[];
}
