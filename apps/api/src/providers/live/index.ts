import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMockDataset,
  buildSentiment,
  buildThemeModel,
  percentileRank,
  type CapitalSplit,
  type Candle,
  type ChipLevel,
  type CyclePayload,
  type DistributionBucket,
  type FlowPeriod,
  type FlowPeriodKey,
  type FlowPayload,
  type FlowSeriesTone,
  type FuturesPayload,
  type IndexQuote,
  type IndustryFlowRow,
  type MainlineEvent,
  type MainlinePayload,
  type MarketInsight,
  type MarketOverview,
  type MarketTape,
  type MarketTheme,
  type RiskPayload,
  type SearchItem,
  type SectorSnapshot,
  type SessionState,
  type SourceMeta,
  type StockPayload,
  type StockProfile,
  type StockSummary,
  type ThemeLeader,
  type UniversePayload,
} from '@am/contracts';
import type { MarketDataProvider } from '../types';
import { ProviderError } from '../types';
import { TtlCache, mapLimit, round } from './http';
import { EastmoneyIndustry, eastmoneyIndustry, eastmoneyLiquidity, type EmBoardFlow, type EmFlowDay } from './eastmoney';
import * as qq from './tencent';
import { getMacroCycle } from './macro';
import * as sina from './sina';
import { buildRiskPayload, fetchCreditSnapshot, fetchPcrSnapshot } from './risk';
import { buildFuturesPayload } from './futures';
import { DATA_DIR, readJsonFile, writeJsonAtomic } from './storage';

/**
 * 实时渠道：腾讯行情（报价/分时/K线/四档资金）+ 新浪（全市场/概念资金）
 * + 东方财富（行业板块真实四档 + 20 日历史、涨停池/炸板池）。
 *
 * 行业资金流以东财为主线：收盘后落盘板块清单与 20 日真实四档，盘中用 ulist
 * 批量刷新今日四档；东财不可用时完整回退新浪口径。两融、北向、财报、龙虎榜、
 * 历史分位样本等无法真实获取的字段保留演示值，并在 source.note 与页面脚注标注。
 */

const INDEX_META = [
  { code: 'sh000001', name: '上证指数' },
  { code: 'sz399001', name: '深证成指' },
  { code: 'sz399006', name: '创业板指' },
  { code: 'sh000688', name: '科创50' },
  { code: 'sh000300', name: '沪深300' },
  { code: 'bj899050', name: '北证50' },
] as const;

const CURATED_CODES = ['300308', '600519', '300750', '688256', '601899', '600036'];

const MODULES = [
  { label: '盘面结构', sub: '指数 · 涨跌分布 · 情绪温度', href: '/' },
  { label: '行业资金流', sub: '主力净流入 · 多周期 · 资金结构', href: '/flow' },
  { label: '市场主线', sub: '阶段判定 · 强度与拥挤度', href: '/mainlines' },
  { label: '个股分析', sub: 'K线 · 四档资金 · 成本分布', href: '/stocks' },
  { label: '风险雷达', sub: '六轴压力状态 · 验证徽标 · 段式预警', href: '/risk' },
  { label: '股指期货', sub: '前20会员多空 · 基差 · 持仓趋势', href: '/futures' },
  { label: '经济周期', sub: '增长 × 通胀 · 资产映射', href: '/cycle' },
  { label: '知识宇宙', sub: '宏观 → 中观 → 微观', href: '/universe' },
];

/** 新浪概念里混有风格/持仓/指数类条目，主线只保留题材类 */
const NON_THEME = /重仓|大盘|中盘|小盘|超大盘|绩优|预盈|预亏|破净|次新|低价|高价|含B|含H|参股|股权|整体上市|融资融券|深成500|上证180|上证50|沪深300|中证500|MSCI|标普|富时|基金|保险|券商|社保|QFII|信托|央企|国资|ST|新股|送转|摘帽|壳资源|中字头|百元股|举牌|增持|回购|股权激励|机构|证金|汇金|深证100|央视50|红利|价值|成长|龙头|超跌|反弹|高股息|低市盈率|高市盈率|预增|预减|业绩|AB股|GDR|H股|B股|昨日|涨停|跌停|换手|龙虎榜|^(科创|创业板|上证|深证|中证|沪深)|50$/;

const DIST_LABELS = [
  '跌停',
  '≤-7%',
  '-7~-5',
  '-5~-3',
  '-3~-1',
  '-1~0',
  '平盘',
  '0~1',
  '1~3',
  '3~5',
  '5~7',
  '≥7%',
  '涨停',
];

const DAY = 86_400_000;

function source(provider: string, mode: SourceMeta['mode'], note: string, asOf?: string): SourceMeta {
  return { provider, mode, asOf: asOf ?? new Date().toISOString(), note };
}

/** 交易所不同板块的涨跌停幅度（%） */
function limitCap(code: string): number {
  if (/^(30|68)/.test(code)) return 20;
  if (/^(4|8|92)/.test(code)) return 30;
  return 10;
}

function isLimitUp(code: string, name: string, changePct: number): boolean {
  const cap = limitCap(code);
  const limit = cap === 10 && name.includes('ST') ? 5 : cap;
  return changePct >= limit - 0.15;
}

function quoteTimeToIso(time: string): string {
  if (!time || time.length < 14) return new Date().toISOString();
  return `${time.slice(0, 4)}-${time.slice(4, 6)}-${time.slice(6, 8)}T${time.slice(8, 10)}:${time.slice(10, 12)}:${time.slice(12, 14)}+08:00`;
}

function shanghaiClock(): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return {
    date: `${pick('year')}${pick('month')}${pick('day')}`,
    minutes: Number(pick('hour')) * 60 + Number(pick('minute')),
  };
}

function sessionState(quoteTime: string): { session: SessionState; label: string } {
  const clock = shanghaiClock();
  if (!quoteTime || quoteTime.slice(0, 8) !== clock.date) return { session: 'closed', label: '已收盘' };
  if (clock.minutes < 9 * 60 + 30) return { session: 'pre', label: '集合竞价' };
  if (clock.minutes <= 11 * 60 + 30) return { session: 'open', label: '盘中' };
  if (clock.minutes < 13 * 60) return { session: 'break', label: '午间休市' };
  if (clock.minutes <= 15 * 60) return { session: 'open', label: '盘中' };
  return { session: 'closed', label: '已收盘' };
}

function sample(values: number[], size = 40): number[] {
  if (values.length <= size) return values;
  const step = (values.length - 1) / (size - 1);
  return Array.from({ length: size }, (_, i) => values[Math.round(i * step)]);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function shanghaiDay(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/** yyyyMMdd / yyyy-MM-dd → yyyy-MM-dd；无法解析返回 undefined */
function isoDate(value: string | undefined): string | undefined {
  const digits = (value ?? '').replace(/\D/g, '');
  if (digits.length < 8) return undefined;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

function buildDistribution(
  stocks: sina.SinaStock[],
  limitUpCodes: Set<string>,
  limitDownCodes: Set<string>,
): DistributionBucket[] {
  const counts = new Array(DIST_LABELS.length).fill(0) as number[];
  for (const stock of stocks) {
    const pct = stock.changePct;
    let index: number;
    if (limitUpCodes.has(stock.code)) index = 12;
    else if (limitDownCodes.has(stock.code)) index = 0;
    else if (pct <= -7) index = 1;
    else if (pct < -5) index = 2;
    else if (pct < -3) index = 3;
    else if (pct < -1) index = 4;
    else if (pct < 0) index = 5;
    else if (pct === 0) index = 6;
    else if (pct <= 1) index = 7;
    else if (pct <= 3) index = 8;
    else if (pct <= 5) index = 9;
    else if (pct <= 7) index = 10;
    else index = 11;
    counts[index] += 1;
  }
  return DIST_LABELS.map((label, i) => {
    const kind: DistributionBucket['kind'] =
      i === 0 ? 'limitDown' : i === DIST_LABELS.length - 1 ? 'limitUp' : i === 6 ? 'flat' : i < 6 ? 'down' : 'up';
    const tone: DistributionBucket['tone'] =
      kind === 'flat' ? 'flat' : kind === 'down' || kind === 'limitDown' ? 'down' : 'up';
    return { label, count: counts[i], kind, tone };
  }).reverse(); // 分桶按涨幅升序计数，展示顺序按看盘习惯从涨停到跌停
}

/** 展示用 0-100 强度指数；阶段判定必须用原始价格序列，禁止用该序列计算收益率 */
function normalizeSpark(prices: number[], size = 20): number[] {
  if (prices.length === 0) return new Array(size).fill(50);
  const values = prices.slice(-size);
  while (values.length < size) values.unshift(values[0]);
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max - min < 1e-9) return new Array(size).fill(50);
  return values.map((value) => round(((value - min) / (max - min)) * 100, 1));
}

function dailyReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0) out.push(closes[i] / closes[i - 1] - 1);
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 5) return 0;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    num += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

function buildVolumeProfile(candles: Candle[], levels = 26): ChipLevel[] {
  const window = candles.slice(-60);
  if (window.length === 0) return [];
  const min = Math.min(...window.map((c) => c.low));
  const max = Math.max(...window.map((c) => c.high));
  if (!(max > min)) return [];
  const step = (max - min) / levels;
  const weights = new Array(levels).fill(0) as number[];
  for (const candle of window) {
    const lo = Math.max(0, Math.floor((candle.low - min) / step));
    const hi = Math.min(levels - 1, Math.floor((candle.high - min) / step));
    const span = Math.max(1, hi - lo + 1);
    for (let i = lo; i <= hi; i += 1) weights[i] += candle.volume / span;
  }
  const total = weights.reduce((s, v) => s + v, 0);
  if (total <= 0) return [];
  return weights.map((weight, i) => ({
    price: round(min + step * (i + 0.5), 2),
    weight: round((weight / total) * 100, 2),
  }));
}

function exchangeOf(code: string): StockProfile['exchange'] {
  // 北交所 920 段必须先于 9 开头判断
  if (/^(4|8|92)/.test(code)) return 'BJ';
  if (/^(6|9)/.test(code)) return 'SH';
  return 'SZ';
}

/** 交易所板块标签：非内置标的没有题材标签时，用真实板块归属兜底 */
function boardTag(code: string): string {
  if (/^(4|8|92)/.test(code)) return '北交所';
  if (/^68/.test(code)) return '科创板';
  if (/^30/.test(code)) return '创业板';
  if (/^6/.test(code)) return '沪市主板';
  return '深市主板';
}

const DEMO = buildMockDataset();

const STOCK_CACHE_FILE = join(DATA_DIR, 'last-stocks.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_STOCK_CACHE_FILE = join(tmpdir(), 'a-market-last-stocks.json');

interface StockCacheFile {
  savedAt?: string;
  stocks?: sina.SinaStock[];
}

async function readStockCache(): Promise<StockCacheFile> {
  let parsed = await readJsonFile<StockCacheFile>(STOCK_CACHE_FILE);
  if (!parsed || !Array.isArray(parsed.stocks)) {
    const legacy = await readJsonFile<StockCacheFile>(LEGACY_STOCK_CACHE_FILE);
    if (legacy && Array.isArray(legacy.stocks)) {
      parsed = legacy;
      await writeJsonAtomic(STOCK_CACHE_FILE, legacy).catch(() => undefined);
    }
  }
  return parsed && Array.isArray(parsed.stocks) ? parsed : {};
}

async function writeStockCache(stocks: sina.SinaStock[]): Promise<void> {
  await writeJsonAtomic(STOCK_CACHE_FILE, { savedAt: new Date().toISOString(), stocks });
}

const SECTOR_CACHE_FILE = join(DATA_DIR, 'last-sectors.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_SECTOR_CACHE_FILE = join(tmpdir(), 'a-market-last-sectors.json');

interface SectorCacheFile {
  savedAt?: string;
  industry?: sina.SinaSectorQuote[];
  concept?: sina.SinaSectorQuote[];
}

function validSectors(quotes: sina.SinaSectorQuote[] | undefined): boolean {
  return Array.isArray(quotes) && quotes.filter((quote) => quote.amount > 0).length >= 5;
}

function pickSectorCache(
  parsed: SectorCacheFile | null,
  kind: 'industry' | 'concept',
): { savedAt: string | null; quotes: sina.SinaSectorQuote[] } | null {
  const quotes = parsed?.[kind];
  return quotes && validSectors(quotes) ? { savedAt: parsed?.savedAt ?? null, quotes } : null;
}

async function readSectorCache(
  kind: 'industry' | 'concept',
): Promise<{ savedAt: string | null; quotes: sina.SinaSectorQuote[] | null }> {
  let hit = pickSectorCache(await readJsonFile<SectorCacheFile>(SECTOR_CACHE_FILE), kind);
  if (!hit) {
    const legacy = await readJsonFile<SectorCacheFile>(LEGACY_SECTOR_CACHE_FILE);
    hit = pickSectorCache(legacy, kind);
    if (hit && legacy) await writeJsonAtomic(SECTOR_CACHE_FILE, legacy).catch(() => undefined);
  }
  return hit ?? { savedAt: null, quotes: null };
}

async function writeSectorCache(kind: 'industry' | 'concept', quotes: sina.SinaSectorQuote[]): Promise<void> {
  const existing = (await readJsonFile<SectorCacheFile>(SECTOR_CACHE_FILE)) ?? {};
  await writeJsonAtomic(SECTOR_CACHE_FILE, {
    ...existing,
    savedAt: new Date().toISOString(),
    [kind]: quotes,
  });
}

function tradedStocks(stocks: sina.SinaStock[]): number {
  return stocks.filter((stock) => stock.amount > 0).length;
}

function movedStocks(stocks: sina.SinaStock[]): number {
  return stocks.filter((stock) => stock.changePct !== 0).length;
}

export class LiveProvider implements MarketDataProvider {
  readonly id = 'live';
  readonly label = '实时行情 · 腾讯 + 新浪 + 东财';

  private readonly cache = new TtlCache();
  private readonly emIndustry = new EastmoneyIndustry();
  private snapshotAsOf: string | null = null;
  private sectorAsOf: string | null = null;
  private lastSnapshotWrite = 0;
  private readonly lastSectorWrite = { industry: 0, concept: 0 };
  /** 最近一次成功的涨停/炸板池：上游短暂失败时按同一交易日回放，避免整页降级 */
  private lastPools: {
    key: string;
    limitUp: sina.LimitPool;
    broken: sina.LimitPool;
    limitDown?: sina.LimitPool;
    savedAt: number;
  } | null = null;
  /** 东财行业板块今日四档；失败返回 null，调用方回退新浪。 */
  private emFlows() {
    return this.cache.get('em-industry-flows', 60_000, () => this.emIndustry.liveFlows());
  }

  /** 两融余额/北向成交额：披露滞后一日，取最新可得日期（盘中即上一交易日）。 */
  private liquidity() {
    return this.cache.get('em-liquidity', 30 * 60_000, () => eastmoneyLiquidity());
  }

  private persistSnapshot(stocks: sina.SinaStock[]) {
    if (Date.now() - this.lastSnapshotWrite < 10 * 60_000) return;
    this.lastSnapshotWrite = Date.now();
    void writeStockCache(stocks).catch(() => undefined);
  }

  private persistSectors(kind: 'industry' | 'concept', quotes: sina.SinaSectorQuote[]) {
    if (Date.now() - this.lastSectorWrite[kind] < 10 * 60_000) return;
    this.lastSectorWrite[kind] = Date.now();
    void writeSectorCache(kind, quotes).catch(() => undefined);
  }

  /* ------------------------------ 原始数据缓存 ------------------------------ */

  private stocks() {
    return this.cache.get('stocks', 60_000, async () => {
      const snapshot = await sina.getAllStocks().catch(() => [] as sina.SinaStock[]);
      if (tradedStocks(snapshot) >= 1000) {
        this.snapshotAsOf = null;
        this.persistSnapshot(snapshot);
        return snapshot;
      }
      // 盘前/集合竞价：新浪快照价格与成交额归零，改用腾讯榜单的上一交易日收盘数据
      let rankedStocks: sina.SinaStock[] = [];
      try {
        const ranked = await qq.getRankedStocks();
        rankedStocks = ranked.map((stock): sina.SinaStock => ({
          symbol: qq.toTencentSymbol(stock.code),
          code: stock.code,
          name: stock.name,
          price: stock.price,
          prevClose: round(stock.price - stock.change, 2),
          change: stock.change,
          changePct: stock.changePct,
          open: 0,
          high: 0,
          low: 0,
          volume: stock.volume,
          amount: stock.amountWan * 1e4,
          pe: stock.pe,
          pb: stock.pb,
          marketCapWan: stock.marketCap * 1e4,
          floatCapWan: stock.floatCap * 1e4,
          turnoverRate: stock.turnoverRate,
        }));
        if (tradedStocks(rankedStocks) >= 1000) {
          this.snapshotAsOf = null;
          this.persistSnapshot(rankedStocks);
          return rankedStocks;
        }
      } catch (error) {
        console.warn('[live] 盘前全市场快照回退失败', error);
      }
      // 无成交的竞价/盘前重置窗口：优先使用上次有真实成交的收盘快照
      const cached = await readStockCache();
      if ((cached.stocks?.length ?? 0) >= 1000 && tradedStocks(cached.stocks!) >= 1000) {
        this.snapshotAsOf = cached.savedAt ?? null;
        return cached.stocks!;
      }
      this.snapshotAsOf = null;
      if (movedStocks(rankedStocks) >= 1000) return rankedStocks;
      if (movedStocks(snapshot) >= 1000) return snapshot;
      return rankedStocks.length > 0 ? rankedStocks : snapshot;
    });
  }

  /** 活跃股 TTM PE 中位参考：单次腾讯榜单请求，5 分钟缓存 */
  private marketPeTtm() {
    return this.cache
      .get<{ value: number | null }>('market-pe-ttm', 5 * 60_000, async () => {
        try {
          const ranked = await qq.getActiveStocks(200);
          const samples = ranked.map((stock) => stock.pe).filter((value) => value > 0 && value < 300);
          return { value: samples.length >= 50 ? round(median(samples), 1) : null };
        } catch (error) {
          console.warn('[live] 活跃股 PE 中位获取失败', error);
          return { value: null };
        }
      })
      .then((result) => result.value);
  }

  private quotes(symbols: readonly string[]) {
    const key = `quotes:${[...symbols].sort().join(',')}`;
    return this.cache.get(key, 12_000, () => qq.getQuotes(symbols));
  }

  private minute(symbol: string) {
    return this.cache.get(`minute:${symbol}`, 30_000, () => qq.getMinute(symbol));
  }

  private kline(symbol: string, days = 260) {
    return this.cache.get(`kline:${symbol}:${days}`, 5 * 60_000, () => qq.getKline(symbol, days));
  }

  private audit(symbol: string) {
    return this.cache.get(`fund:${symbol}`, 60_000, () => qq.getFundFlow(symbol));
  }

  private sectorQuotes(kind: 'industry' | 'concept') {
    return this.cache.get(`sector-quotes:${kind}`, 60_000, async () => {
      const quotes = await sina.getSectorQuotes(kind);
      if (validSectors(quotes)) {
        if (kind === 'industry') this.sectorAsOf = null;
        this.persistSectors(kind, quotes);
        return quotes;
      }
      // 盘前/集合竞价新浪板块快照归零：优先复用最近一次有效快照，保持成交额口径一致
      const cached = await readSectorCache(kind);
      if (cached.quotes) {
        if (kind === 'industry') this.sectorAsOf = cached.savedAt;
        return cached.quotes;
      }
      // 无快照可用时，用资金流接口补齐涨跌幅与领涨股；amount 仅作辅助，不代表全市场成交额
      const flows = await sina.getSectorFlows(kind).catch(() => [] as sina.SinaSectorFlow[]);
      const flowMap = new Map(flows.map((flow) => [flow.code, flow]));
      return quotes.map((quote) => {
        const flow = flowMap.get(quote.code);
        if (!flow) return quote;
        return {
          ...quote,
          changePct: flow.changePct,
          amount: flow.amount,
          leaderName: quote.leaderName && quote.leaderName !== '--' ? quote.leaderName : flow.leaderName,
          leaderPct: quote.leaderPct !== 0 ? quote.leaderPct : flow.leaderPct,
          leaderSymbol: quote.leaderSymbol && quote.leaderSymbol !== '0' ? quote.leaderSymbol : flow.leaderSymbol,
        };
      });
    });
  }

  private sectorFlows(kind: 'industry' | 'concept') {
    return this.cache.get(`sector-flows:${kind}`, 60_000, () => sina.getSectorFlows(kind));
  }

  private sectorHistory(code: string) {
    return this.cache.get(`sector-history:${code}`, 10 * 60_000, () => sina.getSectorHistory(code));
  }

  private marketFund() {
    return this.cache.get('market-fund', 60_000, async () => {
      const [sh, sz] = await Promise.all([qq.getFundFlow('sh000001'), qq.getFundFlow('sz399001')]);
      const sum = (key: 'mainNetIn' | 'superFlow' | 'bigFlow' | 'normalFlow' | 'smallFlow') =>
        (sh?.[key] ?? 0) + (sz?.[key] ?? 0);
      return {
        mainNetIn: sum('mainNetIn'),
        superFlow: sum('superFlow'),
        bigFlow: sum('bigFlow'),
        normalFlow: sum('normalFlow'),
        smallFlow: sum('smallFlow'),
        history: sh?.history ?? [],
        fiveDay: sh?.fiveDay ?? [],
      };
    });
  }

  /**
   * 涨停/炸板/跌停池的缓存时长。
   * 当日池盘中仍在变化（下午封板的个股要能及时进入梯队），不能按天缓存；
   * 历史日期的池已经定稿，可以长缓存。
   */
  private poolTtl(date?: string): number {
    return date && date === shanghaiClock().date ? 60_000 : DAY;
  }

  private limitUpPool(date?: string) {
    return this.cache.get(`pool:up:${date ?? 'latest'}`, this.poolTtl(date), () => sina.getLimitUpPool(date));
  }

  private brokenPool(date?: string) {
    return this.cache.get(`pool:broken:${date ?? 'latest'}`, this.poolTtl(date), () => sina.getBrokenPool(date));
  }

  private limitDownPool(date?: string) {
    return this.cache.get(`pool:down:${date ?? 'latest'}`, this.poolTtl(date), () => sina.getLimitDownPool(date));
  }

  /* -------------------------------- 盘面总览 -------------------------------- */

  /**
   * 盘面总览。总览是重请求（指数/全市场/行业/涨停池），
   * 市场主线内部也依赖它；这里用 10s TTL + in-flight 去重，
   * 避免切换模块时多个页面同时触发多次全量抓取，把上游打到超时后回落演示。
   */
  getOverview(): Promise<MarketOverview> {
    return this.cache.get('overview', 10_000, () => this.buildOverview());
  }

  private async buildOverview(): Promise<MarketOverview> {
    const symbols = INDEX_META.map((item) => item.code);
    const [quoteMap, stocks, industries, industryFlows, emFlows, minuteMap, shKline, szKline] =
      await Promise.all([
        this.quotes(symbols),
        this.stocks(),
        // 行业/日K 是辅助分区：失败只降级对应面板，不拖垮指数与宽度
        this.sectorQuotes('industry').catch(() => [] as sina.SinaSectorQuote[]),
        this.sectorFlows('industry').catch(() => [] as sina.SinaSectorFlow[]),
        this.emFlows().catch(() => null),
        mapLimit(symbols, 3, async (symbol) => {
          try {
            return [symbol, await this.minute(symbol)] as const;
          } catch {
            return [symbol, null] as const;
          }
        }),
        this.kline('sh000001', 20).catch(() => [] as qq.DailyBar[]),
        this.kline('sz399106', 20).catch(() => [] as qq.DailyBar[]),
      ]);

    const degraded: string[] = [];
    if ((!emFlows || emFlows.length < 30) && (industries.length === 0 || industryFlows.length === 0)) {
      degraded.push('行业');
    }
    if (shKline.length === 0) degraded.push('日K');

    // 盘前最后一个 K 线日期即最近交易日；涨停池必须显式带日期，否则盘前会拿到空池
    const poolDate = shKline.length > 0 ? shKline[shKline.length - 1].date.replace(/-/g, '') : undefined;
    const poolKey = poolDate ?? 'latest';
    const [limitUpResult, brokenResult, limitDownResult] = await Promise.all([
      this.limitUpPool(poolDate).catch(() => null),
      this.brokenPool(poolDate).catch(() => null),
      this.limitDownPool(poolDate).catch(() => null),
    ]);
    let limitUp = limitUpResult;
    let broken = brokenResult;
    let limitDownPool = limitDownResult;
    const cachedPools = this.lastPools?.key === poolKey ? this.lastPools : null;
    if ((!limitUp || !broken) && cachedPools) {
      limitUp = limitUp ?? cachedPools.limitUp;
      broken = broken ?? cachedPools.broken;
      degraded.push('涨停池沿用最近成功数据');
    }
    if (!limitDownPool && cachedPools?.limitDown) {
      limitDownPool = cachedPools.limitDown;
      degraded.push('跌停池沿用最近成功数据');
    }
    if (!limitDownPool) degraded.push('跌停池');
    if (!limitUp || !broken) {
      throw new ProviderError('涨停池/炸板池数据不可用', 503, 'DATA_UNAVAILABLE');
    }
    this.lastPools = { key: poolKey, limitUp, broken, limitDown: limitDownPool ?? undefined, savedAt: Date.now() };

    const primary = quoteMap.get('sh000001');
    if (!primary) throw new ProviderError('腾讯指数报价为空');

    // 分时日期校验：只接受报价日或最近交易日的数据，避免把上一交易日分时冒充今日
    const quoteDay = primary.time.slice(0, 8);
    const lastTradeDay = shKline.length > 0 ? shKline[shKline.length - 1].date.replace(/-/g, '') : '';
    const rawMinutes = new Map(minuteMap);
    const minutes = new Map<string, qq.MinuteSeries>();
    for (const [symbol, series] of rawMinutes) {
      if (!series) continue;
      const day = series.date.replace(/\D/g, '').slice(0, 8);
      if (day.length === 8 && day !== quoteDay && day !== lastTradeDay) continue;
      minutes.set(symbol, series);
    }
    if (rawMinutes.get('sh000001') && !minutes.has('sh000001')) degraded.push('分时');

    const indices: IndexQuote[] = [];
    for (const meta of INDEX_META) {
      const quote = quoteMap.get(meta.code);
      if (!quote) continue;
      const minute = minutes.get(meta.code);
      const spark = minute && minute.points.length > 1
        ? sample(minute.points.map((p) => p.price), 40)
        : [quote.prevClose, quote.price];
      indices.push({
        code: meta.code.slice(2),
        name: meta.name,
        value: round(quote.price, 2),
        change: round(quote.change, 2),
        changePct: round(quote.changePct, 2),
        prevClose: round(quote.prevClose, 2),
        amount: round(quote.amountWan / 1e4, 1),
        spark,
      });
    }
    if (indices.length === 0) throw new ProviderError('指数报价解析失败');

    // 宽度/成交额统一为沪深A股口径：剔除北交所（4/8/92 段），避免标签与数据不一致
    const active = stocks.filter(
      (stock) => (stock.volume > 0 || stock.price > 0) && !/^(4|8|92)/.test(stock.code),
    );
    const activeCodes = new Set(active.map((stock) => stock.code));
    // 涨停/炸板池含北交所，先按沪深A股活跃代码过滤，保证宽度、分布、梯队同一口径
    const poolUp = limitUp.stocks.filter((stock) => activeCodes.has(stock.code));
    const poolBroken = broken.stocks.filter((stock) => activeCodes.has(stock.code));
    const poolDown = limitDownPool ? limitDownPool.stocks.filter((stock) => activeCodes.has(stock.code)) : [];
    const up = active.filter((stock) => stock.changePct > 0).length;
    const down = active.filter((stock) => stock.changePct < 0).length;
    const flat = active.length - up - down;
    const limitDown = poolDown.length;
    const limitUpCount = poolUp.length;
    const brokenCount = poolBroken.length;
    const limitUpCodes = new Set(poolUp.map((stock) => stock.code));
    const limitDownCodes = new Set(poolDown.map((stock) => stock.code));

    // 个股成交额为空（竞价/快照重置）时，用沪深指数成交额兜底；不含北证50，保持沪深A股口径
    const indexTurnover = round(
      indices
        .filter((item) => item.code === '000001' || item.code === '399001')
        .reduce((sum, item) => sum + item.amount, 0),
      1,
    );
    const stockTurnover = round(active.reduce((sum, stock) => sum + stock.amount, 0) / 1e8, 1);
    const turnover = stockTurnover > 0 ? stockTurnover : indexTurnover;
    const prevDate = shKline.length >= 2 ? shKline[shKline.length - 2].date.replace(/-/g, '') : '';
    const prevPool = prevDate ? await this.limitUpPool(prevDate).catch(() => null) : null;
    if (!prevPool) degraded.push('昨日涨停池');

    const stockByCode = new Map(active.map((stock) => [stock.code, stock]));
    const premiumSamples = (prevPool?.stocks ?? [])
      .map((stock) => stockByCode.get(stock.code))
      .filter((stock): stock is sina.SinaStock => Boolean(stock))
      .map((stock) => stock.changePct);
    const premium = premiumSamples.length > 0
      ? round(premiumSamples.reduce((sum, value) => sum + value, 0) / premiumSamples.length, 2)
      : 0;

    const maxBoard = poolUp.reduce((max, stock) => Math.max(max, stock.boards), 1);
    const turnoverEstimate = estimateTurnover(shKline, szKline, turnover);
    const { prevTurnover, turnoverMa5 } = turnoverEstimate;
    const turnoverBasis: MarketOverview['breadth']['turnoverBasis'] =
      turnoverEstimate.available ? 'index-proxy' : 'unavailable';
    if (!turnoverEstimate.available && !degraded.includes('成交额同比')) degraded.push('成交额同比');

    const sentiment = buildSentiment({
      up,
      down,
      flat,
      limitUp: limitUpCount,
      limitDown,
      broken: brokenCount,
      maxBoard,
      premium,
      turnover,
      turnoverMa5,
    });

    const flowMap = new Map(industryFlows.map((row) => [row.code, row]));
    // 行业口径：优先东财真实四档行业板块，不可用时退回新浪行业
    const emSectorFlows = emFlows && emFlows.length >= 30 ? emFlows : null;
    const sectors: SectorSnapshot[] = (
      emSectorFlows
        ? emSectorFlows.map((flow) => ({
            name: flow.name,
            changePct: round(flow.changePct, 2),
            netInflow: round(flow.mainNet / 1e8, 2),
            turnover: round(flow.amount / 1e8, 2),
            leader: flow.leader,
            leaderPct: round(stockByCode.get(flow.leaderCode)?.changePct ?? 0, 2),
          }))
        : industries
            .filter((sector) => sector.amount > 0)
            .map((sector) => {
              const flow = flowMap.get(sector.code);
              return {
                name: sector.name,
                changePct: round(sector.changePct, 2),
                netInflow: round((flow?.netAmount ?? 0) / 1e8, 2),
                turnover: round(sector.amount / 1e8, 2),
                leader: sector.leaderName,
                leaderPct: round(sector.leaderPct, 2),
              };
            })
    ).sort((a, b) => b.changePct - a.changePct);

    const sectorBasis: MarketOverview['sectorBasis'] =
      emSectorFlows ? 'eastmoney' : sectors.length > 0 ? 'sina' : 'missing';
    const sectorAsOf =
      sectorBasis === 'eastmoney'
        ? this.emIndustry.snapshotAsOf() ?? undefined
        : sectorBasis === 'sina'
          ? this.sectorAsOf ?? quoteTimeToIso(primary.time)
          : undefined;
    const sectorStale = sectorAsOf ? shanghaiDay(sectorAsOf) !== (isoDate(primary.time) ?? '') : false;
    const sectorNote =
      sectorBasis === 'eastmoney'
        ? `行业为东财真实四档${sectorStale ? `（快照 ${shanghaiDay(sectorAsOf!)}）` : ''}`
        : sectorBasis === 'sina'
          ? `行业为新浪回退口径（全单净额，非主力分档）${sectorStale ? `（快照 ${shanghaiDay(sectorAsOf!)}）` : ''}`
          : '行业数据暂缺';

    const ladderMap = new Map<number, string[]>();
    for (const stock of poolUp) {
      const list = ladderMap.get(stock.boards) ?? [];
      if (stock.name && !list.includes(stock.name)) list.push(stock.name);
      ladderMap.set(stock.boards, list);
    }
    const ladders = [...ladderMap.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([boards, names]) => ({ level: boards >= 2 ? `${boards}板` : '首板', stocks: names }));

    // 结构速读：只把真实净流入的行业纳入 topTwo；无正流入时明确给出净流出结论
    const inflowSectors = sectors
      .filter((sector) => sector.netInflow > 0)
      .sort((a, b) => b.netInflow - a.netInflow);
    const topTwo = inflowSectors.slice(0, 2);
    const positiveSum = inflowSectors.reduce((sum, sector) => sum + sector.netInflow, 0);
    const topTwoSum = topTwo.reduce((sum, sector) => sum + sector.netInflow, 0);
    const ratio = down > 0 ? up / down : null;
    // 涨跌比只看家数，需配合中位涨幅与两端家数，才能区分「普涨」与「权重拉抬的分化」
    const medianPct = active.length > 0 ? median(active.map((stock) => stock.changePct)) : 0;
    const strongUp = active.filter((stock) => stock.changePct >= 5).length;
    const strongDown = active.filter((stock) => stock.changePct <= -5).length;
    const breadthVerdict =
      ratio === null
        ? '涨跌比暂缺'
        : ratio >= 1.2 && medianPct >= 0.5 && strongUp >= strongDown * 1.5
          ? '普涨'
          : ratio <= 0.8 && medianPct <= -0.5 && strongDown >= strongUp * 1.5
            ? '普跌'
            : ratio > 1 && medianPct < 0
              ? '权重拉抬型分化'
              : ratio < 1 && medianPct > 0
                ? '权重拖累型分化'
                : ratio >= 1
                  ? '结构性偏多'
                  : '结构性偏空';
    const volumeDelta =
      turnoverEstimate.available && prevTurnover > 0
        ? ((turnover - prevTurnover) / prevTurnover) * 100
        : null;
    const sealRate = limitUpCount + brokenCount > 0 ? (limitUpCount / (limitUpCount + brokenCount)) * 100 : 0;
    // 盘中今日成交额是「截至当前累计」，与昨日全天不可直接同比，改为展示进度占比
    const intradayCompare = ['open', 'break'].includes(sessionState(primary.time).session);
    const hottest = [...sentiment.factors]
      .filter((factor) => factor.available)
      .sort((a, b) => b.percentile - a.percentile)
      .slice(0, 2);

    const insights: MarketInsight[] = [
      {
        id: 'sector',
        href: '/flow',
        text:
          sectors.length === 0
            ? '行业资金数据暂缺，暂不生成行业结构结论。'
            : topTwo.length > 0
              ? `${topTwo.map((item) => item.name).join('与')}合计净流入 ${round(topTwoSum, 1)} 亿元，占全部净流入行业的 ${round((topTwoSum / positiveSum) * 100, 1)}%。`
              : '行业主力资金整体净流出，topTwo 暂无可比的正流入行业，资金以防守与低波方向为主。',
      },
      {
        id: 'breadth',
        href: '/mainlines',
        text:
          ratio === null
            ? `下跌家数为 0，涨跌比暂缺；上涨家数占 ${active.length > 0 ? round((up / active.length) * 100, 1) : 0}%，赚钱效应${up > down ? '偏强' : '偏弱'}。`
            : active.length < 1000
              ? `涨跌比 ${round(ratio, 2)}（涨 ${up} / 跌 ${down}），样本家数不足，暂不判断结构。`
              : `涨跌比 ${round(ratio, 2)}（涨 ${up} / 跌 ${down}），中位涨幅 ${medianPct >= 0 ? '+' : ''}${round(medianPct, 2)}%；涨幅≥5% ${strongUp} 家 vs ≤-5% ${strongDown} 家，判断为${breadthVerdict}。`,
      },
      {
        id: 'turnover',
        href: '/flow',
        text:
          volumeDelta === null
            ? `成交额 ${(turnover / 10000).toFixed(2)} 万亿元，日K样本不足，同比暂缺。`
            : intradayCompare
              ? `成交额 ${(turnover / 10000).toFixed(2)} 万亿元，盘中累计，约为上一交易日全天（估算）的 ${round((turnover / prevTurnover) * 100, 1)}%。`
              : `成交额 ${(turnover / 10000).toFixed(2)} 万亿元，较上一交易日${volumeDelta >= 0 ? '放量' : '缩量'} ${Math.abs(round(volumeDelta, 1))}%。`,
      },
      {
        id: 'sentiment',
        href: '/mainlines',
        text: `涨停 ${limitUpCount} 家、炸板 ${brokenCount} 家，封板率 ${round(sealRate, 1)}%；情绪温度 ${sentiment.temperature}（${sentiment.emotion}），${
          hottest.length > 0 ? `${hottest.map((item) => item.label).join('、')}分位最高` : '分项数据暂缺'
        }。`,
      },
    ];

    const primaryMinute = minutes.get('sh000001');
    const degradedNote = degraded.length > 0 ? ` · 降级：${degraded.join('、')}` : '';
    const snapshotBranch = this.snapshotAsOf || this.sectorAsOf
      ? `盘前快照重置 · 展示最近有效快照`
      : `腾讯/新浪/东财实时行情`;
    const turnoverNote = turnoverEstimate.available ? ' · 成交额同比按指数量能估算' : ' · 成交额同比暂缺';

    return {
      asOf: quoteTimeToIso(primary.time),
      session: sessionState(primary.time).session,
      sessionLabel: sessionState(primary.time).label,
      indices,
      breadth: {
        up,
        down,
        flat,
        limitUp: limitUpCount,
        limitDown,
        broken: brokenCount,
        turnover,
        prevTurnover,
        turnoverMa5,
        turnoverBasis,
        turnoverEstimated: turnoverEstimate.available,
        poolDate: isoDate(limitUp.date) ?? isoDate(poolDate),
        maxBoard,
        premium,
        sentiment,
        temperature: sentiment.temperature,
        emotion: sentiment.emotion,
      },
      distribution: buildDistribution(active, limitUpCodes, limitDownCodes),
      intraday: {
        index: '上证指数',
        prevClose: round(primary.prevClose, 2),
        date: primaryMinute ? isoDate(primaryMinute.date) : undefined,
        points: primaryMinute?.points ?? [],
      },
      sectors,
      sectorBasis,
      sectorAsOf,
      ladders,
      insights,
      degraded,
      source: source(
        '腾讯行情 · 新浪财经 · 东财行业/涨停池',
        'mixed',
        `${snapshotBranch} · 宽度/成交额为沪深A股（不含北交所） · ${sectorNote} · 情绪分位为模拟基准${turnoverNote}${degradedNote}`,
        this.snapshotAsOf ?? this.sectorAsOf ?? quoteTimeToIso(primary.time),
      ),
    };
  }

  /* ------------------------------- 顶部行情带 ------------------------------ */

  /**
   * 顶部行情带：只取指数报价、分时火花与涨跌家数/成交额。
   * 复用 quotes(12s) / minute(30s) / stocks(60s) 缓存，5s 合并去重，
   * 避免为了刷新顶部而反复触发完整 overview 的全量抓取。
   */
  getTape(): Promise<MarketTape> {
    return this.cache.get('tape', 5_000, () => this.buildTape());
  }

  private async buildTape(): Promise<MarketTape> {
    const symbols = INDEX_META.map((item) => item.code);
    const [quoteMap, stocks, minuteMap] = await Promise.all([
      this.quotes(symbols),
      this.stocks(),
      mapLimit(symbols, 3, async (symbol) => {
        try {
          return [symbol, await this.minute(symbol)] as const;
        } catch {
          return [symbol, null] as const;
        }
      }),
    ]);

    const primary = quoteMap.get('sh000001');
    if (!primary) throw new ProviderError('腾讯指数报价为空');
    const minutes = new Map(minuteMap);

    const indices: IndexQuote[] = [];
    for (const meta of INDEX_META) {
      const quote = quoteMap.get(meta.code);
      if (!quote) continue;
      const minute = minutes.get(meta.code);
      const spark = minute && minute.points.length > 1
        ? sample(minute.points.map((point) => point.price), 40)
        : [quote.prevClose, quote.price];
      indices.push({
        code: meta.code.slice(2),
        name: meta.name,
        value: round(quote.price, 2),
        change: round(quote.change, 2),
        changePct: round(quote.changePct, 2),
        prevClose: round(quote.prevClose, 2),
        amount: round(quote.amountWan / 1e4, 1),
        spark,
      });
    }
    if (indices.length === 0) throw new ProviderError('指数报价解析失败');

    // 顶部行情带与盘面同口径：沪深A股，不含北交所
    const active = stocks.filter(
      (stock) => (stock.volume > 0 || stock.price > 0) && !/^(4|8|92)/.test(stock.code),
    );
    const up = active.filter((stock) => stock.changePct > 0).length;
    const down = active.filter((stock) => stock.changePct < 0).length;
    const stockTurnover = round(active.reduce((sum, stock) => sum + stock.amount, 0) / 1e8, 1);
    const indexTurnover = round(
      indices
        .filter((item) => item.code === '000001' || item.code === '399001')
        .reduce((sum, item) => sum + item.amount, 0),
      1,
    );
    const turnover = stockTurnover > 0 ? stockTurnover : indexTurnover;
    const parsedSession = sessionState(primary.time);

    return {
      asOf: quoteTimeToIso(primary.time),
      time: `${primary.time.slice(8, 10)}:${primary.time.slice(10, 12)}`,
      session: parsedSession.session,
      sessionLabel: parsedSession.label,
      indices,
      breadth: { up, down, turnover },
      source: source(
        '腾讯行情 · 新浪财经',
        'mixed',
        '指数报价 12s · 分时 30s · 涨跌家数/成交额 60s 缓存',
        quoteTimeToIso(primary.time),
      ),
    };
  }

  /* -------------------------------- 行业资金流 ------------------------------- */

  async getFlow(): Promise<FlowPayload> {
    const em = await this.emFlowPayload().catch((error) => {
      console.warn('[live] 东财行业资金流构建失败，回退新浪口径', error);
      return null;
    });
    if (em) return em;
    return this.sinaFlow();
  }

  /** 东财真实四档（今日/5日/10日 + 20日累计）；历史未就绪时仍可用，图表按需补齐。 */
  private async emFlowPayload(): Promise<FlowPayload | null> {
    const [liveFlows, benchmark, liquidity] = await Promise.all([
      this.emFlows(),
      this.quotes(['sh000001']).catch(() => new Map<string, qq.TencentQuote>()),
      this.liquidity().catch(() => null),
    ]);
    if (!liveFlows || liveFlows.length < 30) return null;

    const clock = shanghaiClock();
    const quoteTime = benchmark.get('sh000001')?.time ?? '';
    const todayLive = quoteTime.slice(0, 8) === clock.date && clock.minutes >= 9 * 60 + 30;
    const todayIso = `${clock.date.slice(0, 4)}-${clock.date.slice(4, 6)}-${clock.date.slice(6, 8)}`;

    const leaderCodes = [...new Set(liveFlows.map((flow) => flow.leaderCode).filter(Boolean))];
    const leaderQuotes = leaderCodes.length > 0
      ? await this
          .quotes(leaderCodes.map((code) => qq.toTencentSymbol(code)))
          .catch(() => new Map<string, qq.TencentQuote>())
      : new Map<string, qq.TencentQuote>();
    const leaderPct = (flow: EmBoardFlow) =>
      round(leaderQuotes.get(qq.toTencentSymbol(flow.leaderCode))?.changePct ?? 0, 2);

    // 资金水位必须与行业表同源：直接汇总东财行业的超大/大/中/小四档，
    // 不再混用腾讯指数口径，避免同页「超大单」出现两个不同数值。
    const capitalRows = liveFlows.filter(
      (flow) => round(flow.mainNet / 1e8, 2) !== 0 || round(flow.amount / 1e8, 2) !== 0,
    );
    const tierSum = (pick: (flow: EmBoardFlow) => number) =>
      round(capitalRows.reduce((sum, flow) => sum + pick(flow), 0) / 1e8, 1);

    // 20 日累计字段在部分环境可能为空，此时退到真实的 10 日累计并在表头标注
    const has20d = liveFlows.some((flow) => flow.mainNet20d !== 0);
    const rangeOf = (flow: EmBoardFlow) => (has20d ? flow.mainNet20d : flow.mainNet10d);

    const specs: {
      key: FlowPeriodKey;
      label: string;
      main: (flow: EmBoardFlow) => number;
      superNet: (flow: EmBoardFlow) => number;
      largeNet: (flow: EmBoardFlow) => number;
      change: (flow: EmBoardFlow) => number;
      ratio: (flow: EmBoardFlow) => number;
      turnover: (flow: EmBoardFlow) => number;
    }[] = [
      {
        key: '1d',
        label: '最新',
        main: (flow) => flow.mainNet,
        superNet: (flow) => flow.superNet,
        largeNet: (flow) => flow.largeNet,
        change: (flow) => flow.changePct,
        ratio: (flow) => flow.mainRatio,
        turnover: (flow) => flow.amount,
      },
      {
        key: '5d',
        label: '5日',
        main: (flow) => flow.mainNet5d,
        superNet: (flow) => flow.superNet5d,
        largeNet: (flow) => flow.largeNet5d,
        change: (flow) => flow.changePct5d,
        ratio: (flow) => flow.mainRatio5d,
        turnover: (flow) =>
          flow.mainRatio5d !== 0 ? Math.abs(flow.mainNet5d / (flow.mainRatio5d / 100)) : flow.amount * 5,
      },
      {
        key: '10d',
        label: '10日',
        main: (flow) => flow.mainNet10d,
        superNet: (flow) => flow.superNet10d,
        largeNet: (flow) => flow.largeNet10d,
        change: (flow) => flow.changePct10d,
        ratio: (flow) => flow.mainRatio10d,
        turnover: (flow) =>
          flow.mainRatio10d !== 0 ? Math.abs(flow.mainNet10d / (flow.mainRatio10d / 100)) : flow.amount * 10,
      },
    ];

    const periods: FlowPeriod[] = specs.map((spec) => {
      const rows: IndustryFlowRow[] = liveFlows
        .map((flow) => ({
          name: flow.name,
          changePct: round(spec.change(flow), 2),
          mainNet: round(spec.main(flow) / 1e8, 2),
          superNet: round(spec.superNet(flow) / 1e8, 2),
          largeNet: round(spec.largeNet(flow) / 1e8, 2),
          mainNetRange: round(rangeOf(flow) / 1e8, 2),
          ratio: round(spec.ratio(flow), 2),
          turnover: round(spec.turnover(flow) / 1e8, 2),
          leader: flow.leader,
          leaderPct: leaderPct(flow),
        }))
        .filter((row) => row.mainNet !== 0 || row.turnover !== 0)
        .sort((a, b) => b.mainNet - a.mainNet);

      return {
        key: spec.key,
        label: spec.label,
        totalMainNet: round(rows.reduce((total, row) => total + row.mainNet, 0), 2),
        totalSuperNet: round(rows.reduce((total, row) => total + row.superNet, 0), 2),
        upCount: rows.filter((row) => row.mainNet > 0).length,
        downCount: rows.filter((row) => row.mainNet < 0).length,
        industries: rows,
      };
    }).filter((period) => period.key === '1d' || period.industries.some((row) => row.mainNet !== 0));

    // 超大/大单直接由行业表合计派生，保证与统计带逐位一致；中/小单仍汇总原始四档。
    const day = periods[0];
    const capital: CapitalSplit = {
      superLarge: round(day.totalSuperNet, 1),
      large: round(day.totalMainNet - day.totalSuperNet, 1),
      medium: tierSum((flow) => flow.mediumNet),
      small: tierSum((flow) => flow.smallNet),
    };

    const sankey = buildContributionSankey(liveFlows);
    const chartBoards = [...liveFlows]
      .sort((a, b) => Math.abs(rangeOf(b)) - Math.abs(rangeOf(a)))
      .slice(0, 4)
      .map((flow) => flow.code);
    const historyByCode = await this.emIndustry.dailyHistory(chartBoards);
    const history = buildEmFlowHistory(liveFlows, historyByCode, todayIso, todayLive);

    return {
      periods,
      sankey,
      capital,
      capitalBasis: 'eastmoney',
      netBasis: 'main',
      marginBalance: liquidity?.marginBalance ?? DEMO.flow.marginBalance,
      marginHistory: liquidity?.marginHistory ?? [],
      northboundTurnover: liquidity?.northboundTurnover ?? DEMO.flow.northboundTurnover,
      northboundHistory: liquidity?.northboundHistory ?? [],
      history,
      rangeLabel: has20d ? '20日累计' : '10日累计',
      liquidityDate: liquidity?.date,
      source: source(
        '东方财富行业资金流 · 腾讯行情',
        'mixed',
        `行业主力/超大/大/中/小单为东财真实四档（含盘中实时） · 5/10 日为真实累计 · ${
          has20d ? '20 日累计为东财口径（盘中截至上一交易日）' : '20 日字段缺失，累计列回退 10 日真实值'
        } · 成交额按净额÷净占比反推 · ${liquidity ? `两融/北向为 ${liquidity.date} 真实值` : '两融/北向演示'}`,
      ),
    };
  }

  /** 新浪口径回退：行业净额为新浪全单口径（inamount − outamount），不提供超大/大单分档。 */
  private async sinaFlow(): Promise<FlowPayload> {
    const [industries, industryFlows, capitalFund, benchmark, liquidity] = await Promise.all([
      this.sectorQuotes('industry'),
      this.sectorFlows('industry'),
      this.marketFund(),
      this.quotes(['sh000001']).catch(() => new Map<string, qq.TencentQuote>()),
      this.liquidity().catch(() => null),
    ]);

    const clock = shanghaiClock();
    const quoteTime = benchmark.get('sh000001')?.time ?? '';
    // 仅当指数行情为当日、且板块快照不是盘前兜底缓存时，才把“今日实时”并入多日周期
    const todayLive = this.sectorAsOf === null && quoteTime.slice(0, 8) === clock.date;

    const histories = await mapLimit(industries, 6, async (sector) => {
      try {
        return await this.sectorHistory(sector.code);
      } catch {
        return [] as sina.SectorHistoryDay[];
      }
    });

    const capital: CapitalSplit = {
      superLarge: round(capitalFund.superFlow / 1e8, 1),
      large: round(capitalFund.bigFlow / 1e8, 1),
      medium: round(capitalFund.normalFlow / 1e8, 1),
      small: round(capitalFund.smallFlow / 1e8, 1),
    };

    const specs: { key: FlowPeriodKey; label: string; days: number }[] = [
      { key: '1d', label: '最新', days: 1 },
      { key: '5d', label: '5日', days: 5 },
      { key: '10d', label: '10日', days: 10 },
      { key: '20d', label: '20日', days: 20 },
    ];

    const liveByCode = new Map(industryFlows.map((flow) => [flow.code, flow]));

    const periods: FlowPeriod[] = specs.map((spec) => {
      const rows: IndustryFlowRow[] = [];

      industries.forEach((sector, index) => {
        const history = histories[index] ?? [];
        const live = liveByCode.get(sector.code);
        // 历史接口通常滞后一日：当日行情可用且历史未含今日时，用实时值补齐“今日”这一段
        const includesToday = history[0]?.date.replace(/-/g, '') === clock.date;
        const useLive = todayLive && !includesToday && Boolean(live);

        // 冷启动或单板块历史请求失败时，最新一日仍可由实时快照还原；
        // 多日窗口与区间累计缺少历史依据，显式留空，不用 0 或单日值冒充。
        if (history.length === 0) {
          if (spec.key !== '1d' || !live) return;
          if (live.netAmount === 0 && live.amount === 0 && live.changePct === 0) return;
          rows.push({
            name: sector.name,
            changePct: round(live.changePct, 2),
            mainNet: round(live.netAmount / 1e8, 2),
            // 新浪行业接口没有超大/大单分档，显式置空，由前端标注不可用
            superNet: 0,
            largeNet: 0,
            mainNetRange: null,
            ratio: live.amount > 0 ? round((live.netAmount / live.amount) * 100, 2) : 0,
            turnover: round(live.amount / 1e8, 2),
            leader: sector.leaderName,
            leaderPct: round(sector.leaderPct, 2),
          });
          return;
        }

        const windowDays = Math.max(0, Math.min(spec.days - (useLive ? 1 : 0), history.length));
        const window = history.slice(0, windowDays);
        const factors = window.map((day) => 1 + day.changePct / 100);
        if (useLive && live) factors.push(1 + live.changePct / 100);
        const mainNet = round(
          window.reduce((sum, day) => sum + day.netAmount, 0) / 1e8 +
            (useLive && live ? live.netAmount / 1e8 : 0),
          2,
        );
        const changePct = round((factors.reduce((product, factor) => product * factor, 1) - 1) * 100, 2);
        const turnover = round(
          window.reduce((sum, day) => sum + day.amount, 0) / 1e8 + (useLive ? sector.amount / 1e8 : 0),
          2,
        );
        // 20 日累计与 20 日 tab 使用同一窗口（含今日实时），不再多算一天
        const rangeDays = Math.max(0, Math.min(20 - (useLive ? 1 : 0), history.length));
        const mainNetRange = round(
          (history.slice(0, rangeDays).reduce((sum, day) => sum + day.netAmount, 0) +
            (useLive && live ? live.netAmount : 0)) /
            1e8,
          2,
        );
        if (mainNet === 0 && turnover === 0 && changePct === 0) return;

        rows.push({
          name: sector.name,
          changePct,
          mainNet,
          // 新浪行业接口没有超大/大单分档，显式置空，由前端标注不可用
          superNet: 0,
          largeNet: 0,
          mainNetRange,
          ratio: turnover > 0 ? round((mainNet / turnover) * 100, 2) : 0,
          turnover,
          leader: sector.leaderName,
          leaderPct: round(sector.leaderPct, 2),
        });
      });

      rows.sort((a, b) => b.mainNet - a.mainNet);

      return {
        key: spec.key,
        label: spec.label,
        totalMainNet: round(rows.reduce((sum, row) => sum + row.mainNet, 0), 2),
        totalSuperNet: 0,
        upCount: rows.filter((row) => row.mainNet > 0).length,
        downCount: rows.filter((row) => row.mainNet < 0).length,
        industries: rows,
      };
    });

    // 新浪回退没有可对齐的行业四档明细，不生成推导桑基，前端显示占位说明。
    const sankey: FlowPayload['sankey'] = { unit: '亿元', nodes: [], links: [] };
    const history = buildFlowHistory(histories, industries);

    return {
      periods,
      sankey,
      capital,
      capitalBasis: 'tencent-index',
      netBasis: 'all',
      marginBalance: liquidity?.marginBalance ?? DEMO.flow.marginBalance,
      marginHistory: liquidity?.marginHistory ?? [],
      northboundTurnover: liquidity?.northboundTurnover ?? DEMO.flow.northboundTurnover,
      northboundHistory: liquidity?.northboundHistory ?? [],
      history,
      rangeLabel: '20日累计',
      liquidityDate: liquidity?.date,
      source: source(
        '腾讯行情 · 新浪财经',
        'mixed',
        `行业净额为新浪全单口径（主动买入 − 主动卖出，非主力） · 20 日累计含当日实时（可交易时） · 成交额由净额 ÷ 净占比反推 · 超大/大单新浪行业接口不提供 · ${
          liquidity ? `两融/北向为 ${liquidity.date} 真实值` : '两融/北向演示'
        } · 资金水位为腾讯指数（上证指数 + 深证成指）口径，非全市场`,
      ),
    };
  }

  /* -------------------------------- 市场主线 ------------------------------- */

  async getMainlines(): Promise<MainlinePayload> {
    const overview = await this.getOverview();
    const [concepts, conceptFlows] = await Promise.all([
      this.sectorQuotes('concept'),
      this.sectorFlows('concept'),
    ]);

    const flowMap = new Map(conceptFlows.map((row) => [row.code, row]));
    const eligible = concepts.filter(
      (concept) =>
        concept.amount / 1e8 >= 20 &&
        concept.count >= 10 &&
        !NON_THEME.test(concept.name) &&
        flowMap.has(concept.code),
    );
    const pool = eligible.length >= 8 ? eligible : concepts.filter((concept) => flowMap.has(concept.code));
    const candidates = pool
      .map((concept) => {
        const flow = flowMap.get(concept.code)!;
        const inflow = flow.netAmount / 1e8;
        return {
          concept,
          flow,
          score: concept.changePct * 12 + inflow * 0.6 + (concept.amount / 1e8) * 0.01,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);

    if (candidates.length < 4) throw new ProviderError('概念资金数据不足');

    const details = await mapLimit(candidates, 4, async ({ concept, flow }) => {
      const [history, members] = await Promise.all([
        this.sectorHistory(concept.code).catch(() => [] as sina.SectorHistoryDay[]),
        sina.getSectorMembers(concept.code, 100).catch(() => [] as sina.SinaStock[]),
      ]);
      return { concept, flow, history, members };
    });

    const themes: MarketTheme[] = details.map(({ concept, flow, history, members }) => {
      const prices = history
        .slice(0, 20)
        .map((day) => day.avgPrice)
        .filter((price) => price > 0)
        .reverse();
      const spark = normalizeSpark(prices, 20);
      const floatCap = round(members.reduce((sum, member) => sum + member.floatCapWan, 0) / 1e4, 1);
      const limitUp = members.filter((member) => isLimitUp(member.code, member.name, member.changePct)).length;
      const changePct = round(concept.changePct, 2);
      const inflow = round(flow.netAmount / 1e8, 2);
      const turnover = round(concept.amount / 1e8, 1);
      const heat = overview.breadth.turnover > 0 ? round((turnover / overview.breadth.turnover) * 100, 2) : 0;

      const model = buildThemeModel({
        changePct,
        inflow,
        turnover,
        floatCap,
        limitUp,
        spark,
        prices,
        marketTurnover: overview.breadth.turnover,
        marketChangePct: overview.indices.find((index) => index.code === '000300')?.changePct ?? 0,
      });

      const leaders: ThemeLeader[] = [...members]
        .filter((member) => !member.name.includes('ST'))
        .sort((a, b) => b.changePct - a.changePct)
        .slice(0, 3)
        .filter((member) => member.changePct > 0)
        .map((member) => ({
          name: member.name,
          code: member.code,
          changePct: round(member.changePct, 2),
          tag: '成分',
        }));
      // 盘前成分股快照归零，用板块资金接口的领涨股兜底
      if (leaders.length === 0 && flow.leaderName && !flow.leaderName.includes('ST')) {
        leaders.push({
          name: flow.leaderName,
          code: flow.leaderSymbol.replace(/^\D+/, ''),
          changePct: round(flow.leaderPct, 2),
          tag: '领涨',
        });
      }

      const flow5 = round(
        history.slice(0, 5).reduce((sum, day) => sum + day.netAmount, 0) / 1e8,
        2,
      );
      const lastSpark = spark[spark.length - 1];

      return {
        id: concept.code,
        name: concept.name,
        alias: concept.code.toUpperCase(),
        stage: model.stage,
        strength: model.strength,
        crowding: model.crowding,
        changePct,
        turnover,
        floatCap,
        limitUp,
        heat,
        inflow,
        description: `概念平均涨幅 ${changePct >= 0 ? '+' : ''}${changePct}%，成交 ${turnover} 亿元，净${inflow >= 0 ? '流入' : '流出'} ${Math.abs(inflow).toFixed(1)} 亿元${leaders.length > 0 ? `；领涨股 ${leaders[0].name}（${leaders[0].changePct >= 0 ? '+' : ''}${leaders[0].changePct}%）` : ''}。`,
        catalysts: [
          `20 日价格指数 ${lastSpark}（0-100 归一）`,
          `近 5 日净${flow5 >= 0 ? '流入' : '流出'} ${Math.abs(flow5).toFixed(1)} 亿元`,
          `成交占全市场 ${heat}%`,
        ],
        risk: `${model.stage}期 · 拥挤度 ${model.crowding}；主题交易拥挤时波动放大，需结合成交占比与动量确认。`,
        etf: '—',
        leaders,
        spark,
        model: model.model,
      };
    });

    themes.sort((a, b) => b.strength - a.strength);

    const events: MainlineEvent[] = [];
    details.forEach(({ concept, history }) => {
      const theme = themes.find((item) => item.id === concept.code);
      if (!theme) return;
      [...history]
        .sort((a, b) => Math.abs(b.netAmount) - Math.abs(a.netAmount))
        .slice(0, 2)
        .forEach((day) => {
          const value = round(day.netAmount / 1e8, 1);
          events.push({
            date: day.date.slice(5).replace('-', '.'),
            title: `${concept.name} 净${value >= 0 ? '流入' : '流出'} ${Math.abs(value)} 亿元`,
            themeId: theme.id,
            tone: value >= 0 ? 'up' : 'down',
          });
        });
    });
    events.sort((a, b) => b.date.localeCompare(a.date));

    const top = themes.slice(0, 3);
    const summary = [
      `${top.map((theme) => theme.name).join('、')}占据概念强度前列，主线强度 ${top[0]?.strength ?? 0}。`,
      `8 个跟踪主题合计成交 ${round(themes.reduce((sum, theme) => sum + theme.turnover, 0), 0)} 亿元，占全市场 ${round(themes.reduce((sum, theme) => sum + theme.heat, 0), 1)}%。`,
      '阶段与拥挤度由真实涨幅、资金强度、成交占比与 20 日价格序列推导；叙事与 ETF 字段未接入新闻/产品源。',
    ];

    return {
      themes,
      events: events.slice(0, 8),
      summary,
      source: source(
        '新浪概念资金 · 结构模型',
        'mixed',
        '概念涨幅/全单净额/20 日真实价格（价格截至上一交易日）实时推导 · 资金为新浪全单口径（流入−流出，非东财超大+大） · 自由流通市值按前 100 成分的流通市值估算 · ETF 未接入',
        overview.asOf,
      ),
    };
  }

  /* --------------------------------- 个股 ---------------------------------- */

  /** 热门个股：按当日成交额取前 10，动态变化；快照未就绪时回退内置自选。 */
  async getStockList(): Promise<StockSummary[]> {
    return this.cache.get('stock-list', 60_000, async () => {
      const stocks = await this.stocks().catch(() => [] as sina.SinaStock[]);
      const hot: StockSummary[] = [...stocks]
        .filter((stock) => stock.amount > 0 && stock.price > 0)
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 10)
        .map((stock) => ({
          code: stock.code,
          name: stock.name,
          industry: DEMO.stocks[stock.code]?.profile.industry ?? '—',
          price: round(stock.price, 2),
          changePct: round(stock.changePct, 2),
          marketCap: round(stock.marketCapWan / 1e4, 1),
        }));
      if (hot.length >= 6) return hot;

      // 盘前/快照重置：成交额尚未生成，用内置自选兜底
      const symbols = CURATED_CODES.map((code) => qq.toTencentSymbol(code));
      const quotes = await this.quotes(symbols);
      const list: StockSummary[] = [];
      for (const code of CURATED_CODES) {
        const quote = quotes.get(qq.toTencentSymbol(code));
        if (!quote) continue;
        const meta = DEMO.stocks[code];
        list.push({
          code,
          name: quote.name,
          industry: meta?.profile.industry ?? '—',
          price: round(quote.price, 2),
          changePct: round(quote.changePct, 2),
          marketCap: round(quote.marketCap, 1),
        });
      }
      if (list.length === 0) throw new ProviderError('自选股报价为空');
      return list;
    });
  }

  async getStock(code: string): Promise<StockPayload | null> {
    const digits = code.replace(/\D/g, '');
    if (!/^\d{6}$/.test(digits)) return null;
    const symbol = qq.toTencentSymbol(digits);
    const meta = DEMO.stocks[digits];

    let quote: qq.TencentQuote | undefined;
    let bars: qq.DailyBar[] = [];
    let fund: qq.FundFlowSnapshot | null = null;
    let marketPe: number | null = null;
    let industry: string | null = null;
    try {
      // 先确认代码存在，再抓取 K 线等重数据；未知代码保持 404，不误报为“数据不可用”
      const quoteMap = await this.quotes([symbol]);
      quote = quoteMap.get(symbol);
      if (!quote) return null;
      [bars, fund, marketPe, industry] = await Promise.all([
        this.kline(symbol, 260),
        // 四档资金属于非必需字段：失败时保留页面其余结构，单独标记为缺失
        this.audit(symbol).catch((error) => {
          console.warn(`[live] 个股四档资金获取失败 ${code}：${(error as Error).message}`);
          return null;
        }),
        this.marketPeTtm(),
        // 行业标签同样是非必需字段：最多等 1.5 秒，避免东财限流拖慢整页
        Promise.race([
          eastmoneyIndustry(digits),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500)),
        ]),
      ]);
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new ProviderError(`个股行情获取失败：${error.message}`, error.statusCode, error.reason);
      }
      throw new ProviderError(`个股行情获取失败：${(error as Error).message}`, 502, 'DATA_UNAVAILABLE');
    }
    if (!quote) return null;

    // 内置标的用人工整理的产业链，其余标的用东财同行业成交额靠前的成分股
    const peerSeeds = meta?.peers?.length
      ? meta.peers
      : await Promise.race([
          this.industryPeerSeeds(industry, digits),
          new Promise<{ code: string; name: string }[]>((resolve) => setTimeout(() => resolve([]), 2_500)),
        ]);
    const peerData = await this.loadPeers(symbol, bars, peerSeeds);

    const candles: Candle[] = bars.map((bar) => ({
      date: bar.date,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      amount: round((bar.volume * 100 * bar.close) / 1e8, 2),
    }));

    const pe = quote.pe > 0 ? round(quote.pe, 2) : null;
    const pb = round(quote.pb, 2);
    const closes = candles.slice(-260).map((candle) => candle.close);
    // 实盘没有真实 PE 历史，分位按近 1 年收盘价计算，避免用价格序列冒充 PE 分位
    const percentile = closes.length > 30
      ? percentileRank(closes.slice(0, -1), closes[closes.length - 1])
      : null;

    const highs = bars.length > 0 ? Math.max(...bars.map((bar) => bar.high)) : quote.high;
    const lows = bars.length > 0 ? Math.min(...bars.map((bar) => bar.low)) : quote.low;

    const history = fund
      ? fund.history.slice(-10).map((item) => ({
          label: item.date.slice(5).replace('-', '.'),
          value: round(item.mainNetIn / 1e8, 2),
        }))
      : [];

    const profile: StockProfile = {
      code: digits,
      name: quote.name,
      exchange: exchangeOf(digits),
      industry: industry ?? meta?.profile.industry ?? '—',
      price: round(quote.price, 2),
      change: round(quote.change, 2),
      changePct: round(quote.changePct, 2),
      open: round(quote.open, 2),
      high: round(quote.high, 2),
      low: round(quote.low, 2),
      prevClose: round(quote.prevClose, 2),
      turnoverRate: round(quote.turnoverRate, 2),
      amount: round(quote.amountWan / 1e4, 2),
      marketCap: round(quote.marketCap, 1),
      floatCap: round(quote.floatCap, 1),
      pe,
      pb,
      high52: round(highs, 2),
      low52: round(lows, 2),
      tags: meta?.profile.tags?.length ? meta.profile.tags : [boardTag(digits)],
    };

    const finance = meta?.finance ?? [];
    const lhb = meta?.lhb ?? [];
    const northboundHolding = meta?.northboundHolding ?? null;
    const placeholderNote = meta ? '财务/龙虎榜/北向演示' : '财务/龙虎榜/北向未接入';

    return {
      profile,
      candles,
      capital: {
        main: round((fund?.mainNetIn ?? 0) / 1e8, 2),
        superLarge: round((fund?.superFlow ?? 0) / 1e8, 2),
        large: round((fund?.bigFlow ?? 0) / 1e8, 2),
        retail: round(((fund?.normalFlow ?? 0) + (fund?.smallFlow ?? 0)) / 1e8, 2),
        history,
      },
      chips: buildVolumeProfile(candles, 26),
      valuation: {
        pe: pe ?? 0,
        pb,
        percentileBasis: 'price',
        percentile,
        history: closes,
        peersMedian: marketPe === null ? [] : [{ label: '活跃股中位', value: marketPe }],
      },
      finance,
      lhb,
      peers: peerData,
      northboundHolding,
      provenance: {
        capital: fund ? 'live' : 'missing',
        finance: finance.length > 0 ? 'demo' : 'missing',
        lhb: lhb.length > 0 ? 'demo' : 'missing',
        northbound: northboundHolding === null ? 'missing' : 'demo',
      },
      source: source(
        '腾讯行情 · 新浪财经',
        'mixed',
        `报价/日K实时 · ${fund ? '四档资金实时' : '四档资金暂缺'}${industry ? ' · 行业为东财分类' : ''} · 成本分布为推导 · 价格分位基于收盘价序列 · ${placeholderNote}`,
        quoteTimeToIso(quote.time),
      ),
    };
  }

  /** 同行业成交额靠前的成分股，作为非内置标的的关联股候选 */
  private industryPeerSeeds(industry: string | null, code: string) {
    if (!industry) return Promise.resolve([] as { code: string; name: string }[]);
    // 上游短暂失败时不要把空结果缓存太久
    return this.cache.get(`industry-peers:${industry}`, 3 * 60_000, async () => {
      const members = await this.emIndustry.boardMembers(industry, 12);
      return members
        .filter((member) => member.code !== code)
        .slice(0, 4)
        .map((member) => ({ code: member.code, name: member.name }));
    });
  }

  private async loadPeers(
    symbol: string,
    bars: qq.DailyBar[],
    peers: { code: string; name: string }[],
  ): Promise<StockPayload['peers']> {
    if (peers.length === 0) return [];
    const peerSymbols = peers.map((peer) => qq.toTencentSymbol(peer.code));
    const [quoteMap, peerBars] = await Promise.all([
      this.quotes(peerSymbols).catch(() => new Map<string, qq.TencentQuote>()),
      mapLimit(peers, 4, async (peer, index) => {
        try {
          return await this.kline(peerSymbols[index], 60);
        } catch {
          return [] as qq.DailyBar[];
        }
      }),
    ]);

    const ownReturns = dailyReturns(bars.slice(-21).map((bar) => bar.close));
    const out: StockPayload['peers'] = [];
    peers.forEach((peer, index) => {
      const peerSeries = peerBars[index];
      if (!peerSeries || peerSeries.length < 6) return;
      const quote = quoteMap.get(peerSymbols[index]);
      out.push({
        code: peer.code,
        name: quote?.name ?? peer.name,
        corr: round(pearson(ownReturns, dailyReturns(peerSeries.slice(-21).map((bar) => bar.close))), 2),
        changePct: round(quote?.changePct ?? 0, 2),
      });
    });
    return out;
  }

  /* -------------------------------- 周期 / 宇宙 ------------------------------ */

  async getCycle(): Promise<CyclePayload> {
    return getMacroCycle();
  }

  async getUniverse(): Promise<UniversePayload> {
    return DEMO.universe;
  }

  /* --------------------------------- 风险 ---------------------------------- */

  /**
   * 描述型风险雷达：六轴当前状态 + 观察项。
   * 波动/趋势用沪深300日K，广度/拥挤复用盘面总览，杠杆用两融披露值；
   * PCR/信用利差只作为观察项，不参与状态判定。
   */
  getRisk(): Promise<RiskPayload> {
    return this.cache.get('risk', 60_000, async () => {
      const [overview, stocks, hs300, shBars, szBars, liquidity, pcr, credit] = await Promise.all([
        this.getOverview(),
        this.stocks().catch(() => [] as sina.SinaStock[]),
        this.kline('sh000300', 320).catch(() => [] as qq.DailyBar[]),
        this.kline('sh000001', 320).catch(() => [] as qq.DailyBar[]),
        this.kline('sz399106', 320).catch(() => [] as qq.DailyBar[]),
        this.liquidity().catch(() => null),
        fetchPcrSnapshot(),
        fetchCreditSnapshot(),
      ]);

      return buildRiskPayload({
        overview,
        stocks,
        hs300,
        shBars,
        szBars,
        liquidity,
        pcr,
        credit,
        session: overview.session,
        sessionLabel: overview.sessionLabel,
      });
    });
  }

  /* --------------------------------- 期指 ---------------------------------- */

  async getFutures(): Promise<FuturesPayload> {
    return this.cache.get('futures', 20_000, () => buildFuturesPayload());
  }

  /* --------------------------------- 检索 ---------------------------------- */

  async search(keyword: string): Promise<SearchItem[]> {
    const query = keyword.trim().toLowerCase();
    const modules: SearchItem[] = MODULES.map((item) => ({
      id: `module-${item.href.slice(1)}`,
      label: item.label,
      type: 'module',
      sub: item.sub,
      href: item.href,
    }));

    const [stocks, mainlines] = await Promise.all([
      this.stocks().catch(() => [] as sina.SinaStock[]),
      Promise.resolve(this.cache.peek<MainlinePayload>('mainlines')),
    ]);

    const stockItems: SearchItem[] = (query
      ? stocks.filter((stock) => stock.code.includes(query) || stock.name.toLowerCase().includes(query))
      : []
    )
      .slice(0, 8)
      .map((stock) => ({
        id: `stock-${stock.code}`,
        label: `${stock.name} ${stock.code}`,
        type: 'stock',
        sub: `${stock.changePct >= 0 ? '+' : ''}${round(stock.changePct, 2)}% · ${round(stock.marketCapWan / 1e4, 0)} 亿`,
        href: `/stocks/${stock.code}`,
      }));

    const themeItems: SearchItem[] = mainlines
      ? mainlines.themes
          .filter((theme) => !query || theme.name.toLowerCase().includes(query) || theme.alias.toLowerCase().includes(query))
          .slice(0, 4)
          .map((theme) => ({
            id: `theme-${theme.id}`,
            label: theme.name,
            type: 'theme',
            sub: `${theme.stage} · 强度 ${theme.strength}`,
            href: '/mainlines',
          }))
      : [];

    const modulesMatched = query
      ? modules.filter((item) => `${item.label} ${item.sub}`.toLowerCase().includes(query))
      : modules.slice(0, 6);

    return [...modulesMatched, ...themeItems, ...stockItems].slice(0, 12);
  }
}

/* ------------------------------- 计算辅助 -------------------------------- */

/**
 * 成交额同比估算：区域指数日K只有成交量，没有成交额，这里用「成交量 × 收盘价」
 * 作为量能代理，再按今日真实成交额缩放。日K不足 7 根时返回 available=false，
 * 调用方必须显示“同比暂缺”，禁止把今日成交额同时当作昨日值伪装成 0% 缩量。
 */
function estimateTurnover(
  sh: qq.DailyBar[],
  sz: qq.DailyBar[],
  todayTurnover: number,
): { prevTurnover: number; turnoverMa5: number; available: boolean } {
  if (sh.length < 8 || sz.length < 8) {
    return { prevTurnover: 0, turnoverMa5: 0, available: false };
  }
  const szByDate = new Map(sz.map((bar) => [bar.date, bar]));
  const rows = sh
    .map((bar) => {
      const peer = szByDate.get(bar.date);
      const proxy = bar.volume * bar.close + (peer ? peer.volume * peer.close : 0);
      return { date: bar.date, proxy };
    })
    .filter((row) => row.proxy > 0);

  if (rows.length < 8 || !(todayTurnover > 0)) {
    return { prevTurnover: 0, turnoverMa5: 0, available: false };
  }

  const last = rows[rows.length - 1];
  const scale = last.proxy > 0 ? todayTurnover / last.proxy : 0;
  const previous = rows[rows.length - 2];
  const window = rows.slice(-6, -1);
  const ma5 = window.reduce((sum, row) => sum + row.proxy, 0) / window.length;
  if (!(scale > 0) || !(previous.proxy > 0) || !(ma5 > 0)) {
    return { prevTurnover: 0, turnoverMa5: 0, available: false };
  }

  return {
    prevTurnover: round(previous.proxy * scale, 1),
    turnoverMa5: round(ma5 * scale, 1),
    available: true,
  };
}

/**
 * 正贡献拆分：只用东财行业四档的真实值，不做绝对值、不做归一化。
 * - 目标只取主力净流入为正的行业，其余归入「其他行业」；
 * - 连线只保留各档对该行业的正向贡献，负贡献由行业表呈现；
 * - 节点宽度 = 对应连线之和，保证桑基两边严格守恒。
 */
function buildContributionSankey(flows: EmBoardFlow[]): FlowPayload['sankey'] {
  const inflow = flows
    .filter((flow) => flow.mainNet > 0)
    .sort((a, b) => b.mainNet - a.mainNet);
  if (inflow.length < 2) return { unit: '亿元', nodes: [], links: [] };

  const groups = inflow.slice(0, 8).map((flow) => ({ name: flow.name, flows: [flow] }));
  const rest = inflow.slice(8);
  if (rest.length > 0) groups.push({ name: '其他行业', flows: rest });

  const tiers = [
    { id: 'super', name: '超大单', pick: (flow: EmBoardFlow) => flow.superNet },
    { id: 'large', name: '大单', pick: (flow: EmBoardFlow) => flow.largeNet },
    { id: 'medium', name: '中单', pick: (flow: EmBoardFlow) => flow.mediumNet },
    { id: 'small', name: '小单', pick: (flow: EmBoardFlow) => flow.smallNet },
  ];

  const links: FlowPayload['sankey']['links'] = [];
  for (const tier of tiers) {
    for (const group of groups) {
      const value =
        group.flows.reduce((sum, flow) => sum + Math.max(0, tier.pick(flow)), 0) / 1e8;
      if (value >= 0.05) {
        links.push({ source: `src-${tier.id}`, target: `dst-${group.name}`, value: round(value, 1) });
      }
    }
  }
  if (links.length === 0) return { unit: '亿元', nodes: [], links: [] };

  const nodeValue = (id: string, kind: 'source' | 'target') =>
    round(
      links
        .filter((link) => (kind === 'source' ? link.source : link.target) === id)
        .reduce((sum, link) => sum + link.value, 0),
      1,
    );
  const sources: FlowPayload['sankey']['nodes'] = tiers
    .map((tier) => ({
      id: `src-${tier.id}`,
      name: tier.name,
      value: nodeValue(`src-${tier.id}`, 'source'),
      kind: 'source' as const,
    }))
    .filter((node) => node.value > 0);
  const targets: FlowPayload['sankey']['nodes'] = groups
    .map((group) => ({
      id: `dst-${group.name}`,
      name: group.name,
      value: nodeValue(`dst-${group.name}`, 'target'),
      kind: 'target' as const,
    }))
    .filter((node) => node.value > 0)
    .sort((a, b) => {
      if (a.name === '其他行业') return 1;
      if (b.name === '其他行业') return -1;
      return b.value - a.value;
    });

  return { unit: '亿元', nodes: [...sources, ...targets], links };
}

/** 新浪口径的 20 日全单净额轨迹：取 20 日累计规模最大的 4 个行业板块。 */
function buildFlowHistory(
  histories: sina.SectorHistoryDay[][],
  industries: sina.SinaSectorQuote[],
): FlowPayload['history'] {
  const ranked = histories
    .map((history, index) => ({
      history,
      name: industries[index]?.name ?? '',
    }))
    .filter((item) => item.history.length > 0)
    .sort(
      (a, b) =>
        Math.abs(b.history.reduce((sum, day) => sum + day.netAmount, 0)) -
        Math.abs(a.history.reduce((sum, day) => sum + day.netAmount, 0)),
    )
    .slice(0, 4);

  if (ranked.length === 0) return { dates: [], series: [] };

  const rawDates = [...ranked[0].history].reverse().map((day) => day.date);
  const dates = rawDates.map((date) => date.slice(5).replace('-', '.'));
  const tones: FlowSeriesTone[] = ['brass', 'steel', 'clay', 'muted'];

  const series = ranked.map((item, index) => {
    const byDate = new Map(item.history.map((day) => [day.date, day]));
    return {
      name: item.name,
      tone: tones[index] ?? 'steel',
      values: rawDates.map((date) => {
        const day = byDate.get(date);
        return day ? round(day.netAmount / 1e8, 2) : 0;
      }),
    };
  });

  return { dates, series };
}

/** 东财口径的 20 日主力净额轨迹：取 20 日累计规模最大的 4 个行业板块。 */
function buildEmFlowHistory(
  flows: EmBoardFlow[],
  historyByCode: Record<string, EmFlowDay[]>,
  todayIso: string,
  todayLive: boolean,
): FlowPayload['history'] {
  const ranked = flows
    .map((flow) => {
      const days = historyByCode[flow.code] ?? [];
      const includesToday = days[0]?.date === todayIso;
      const useLive = todayLive && !includesToday;
      const span = Math.max(0, 20 - (useLive ? 1 : 0));
      const total =
        days.slice(0, span).reduce((sum, day) => sum + day.mainNet, 0) + (useLive ? flow.mainNet : 0);
      return { flow, days, useLive, span, total };
    })
    .filter((item) => item.days.length > 0)
    .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
    .slice(0, 4);

  if (ranked.length === 0) return { dates: [], series: [] };

  const axis = ranked[0].days.slice(0, ranked[0].span).map((day) => day.date);
  if (ranked[0].useLive) axis.push(todayIso);
  axis.sort();
  const dates = axis.map((date) => date.slice(5).replace('-', '.'));
  const tones: FlowSeriesTone[] = ['brass', 'steel', 'clay', 'muted'];

  const series = ranked.map((item, index) => {
    const byDate = new Map(item.days.map((day) => [day.date, day.mainNet / 1e8]));
    if (item.useLive) byDate.set(todayIso, item.flow.mainNet / 1e8);
    return {
      name: item.flow.name,
      tone: tones[index] ?? 'steel',
      values: axis.map((date) => round(byDate.get(date) ?? 0, 2)),
    };
  });

  return { dates, series };
}
