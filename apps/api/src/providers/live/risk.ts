import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RISK_CAVEATS,
  RISK_MODEL_VERSION,
  RISK_STATE_LABEL,
  classifyRiskState,
  percentileRank,
  riskStateFromScore,
  type MarketOverview,
  type RiskAxis,
  type RiskAxisKey,
  type RiskEpisode,
  type RiskHistoryPoint,
  type RiskObservation,
  type RiskPayload,
  type RiskState,
  type RiskSubSignal,
  type SessionState,
  type SourceMeta,
} from '@am/contracts';
import type { EmLiquidity } from './eastmoney';
import type { SinaStock } from './sina';
import type { DailyBar } from './tencent';
import { requestText } from './http';
import { DATA_DIR, readJsonFile, writeJsonAtomic } from './storage';

/**
 * 描述型风险雷达的数据装配。
 *
 * 这里刻意不做「综合风险分」：M0/M0.5 的回测结论是，除波动外没有稳定的
 * 领先信息；把多项弱信号加权只会制造虚假精度。页面需要的是：
 * - 每个轴可复核的原始读数、分位、口径与时间；
 * - 清楚的验证徽标；
 * - 不承诺预测的段式状态描述。
 */

/* ------------------------------- 基础工具 ------------------------------- */

function round(value: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = average(values);
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function clamp(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function isoDay(date: string): string {
  return `${date}T15:00:00+08:00`;
}

function shanghaiDate(offsetDays = 0): string {
  const target = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(target);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function shanghaiMinutes(): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return Number(pick('hour')) * 60 + Number(pick('minute'));
}

/** 盘中量能折算：把当日部分成交额还原为全日口径，避免上午低估分位 */
function sessionProgress(session: SessionState): number {
  if (session === 'closed') return 1;
  if (session === 'pre') return 0;
  const minutes = shanghaiMinutes();
  if (minutes <= 11 * 60 + 30) return clamp((minutes - 9 * 60 - 30) / 240, 0.02, 1);
  if (session === 'break') return 0.5;
  return clamp((120 + minutes - 13 * 60) / 240, 0.5, 1);
}

function lastValue<T>(items: T[]): T | undefined {
  return items.length > 0 ? items[items.length - 1] : undefined;
}

/* ------------------------------- 波动 / 趋势 ------------------------------- */

interface VolSeries {
  points: Array<{ date: string; value: number }>;
}

function realizedVolSeries(bars: DailyBar[], window = 20): VolSeries {
  const points: Array<{ date: string; value: number }> = [];
  const returns: Array<{ date: string; value: number }> = [];
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1].close;
    const next = bars[i].close;
    if (!(prev > 0) || !(next > 0)) continue;
    returns.push({ date: bars[i].date, value: Math.log(next / prev) });
  }
  for (let i = window - 1; i < returns.length; i += 1) {
    const slice = returns.slice(i - window + 1, i + 1).map((point) => point.value);
    const vol = stdev(slice) * Math.sqrt(252) * 100;
    if (Number.isFinite(vol) && vol > 0) points.push({ date: returns[i].date, value: vol });
  }
  return { points };
}

function percentileOf(points: Array<{ date: string; value: number }>, window = 252): number | null {
  if (points.length < 121) return null;
  const current = points[points.length - 1];
  const history = points.slice(Math.max(0, points.length - 1 - window), points.length - 1).map((point) => point.value);
  if (history.length < 120) return null;
  return round(percentileRank(history, current.value), 1);
}

function trendSeries(bars: DailyBar[], window = 60): {
  points: Array<{ date: string; drawdown: number; maDistance: number }>;
} {
  const points: Array<{ date: string; drawdown: number; maDistance: number }> = [];
  for (let i = window - 1; i < bars.length; i += 1) {
    const slice = bars.slice(i - window + 1, i + 1);
    const high = Math.max(...slice.map((bar) => bar.high || bar.close));
    const ma = average(slice.map((bar) => bar.close));
    const close = bars[i].close;
    if (!(high > 0) || !(ma > 0) || !(close > 0)) continue;
    points.push({
      date: bars[i].date,
      drawdown: (close / high - 1) * 100,
      maDistance: (close / ma - 1) * 100,
    });
  }
  return { points };
}

/* ------------------------------- 量能 ------------------------------- */

function volumeTotals(shBars: DailyBar[], szBars: DailyBar[]): Array<{ date: string; volume: number }> {
  const szByDate = new Map(szBars.map((bar) => [bar.date, bar]));
  const rows: Array<{ date: string; volume: number }> = [];
  for (const bar of shBars) {
    const peer = szByDate.get(bar.date);
    const volume = bar.volume + (peer?.volume ?? 0);
    if (volume > 0) rows.push({ date: bar.date, volume });
  }
  return rows;
}

function volumeRatioSeries(rows: Array<{ date: string; volume: number }>, window = 20): Array<{ date: string; ratio: number }> {
  const points: Array<{ date: string; ratio: number }> = [];
  for (let i = window; i < rows.length; i += 1) {
    const base = average(rows.slice(i - window, i).map((row) => row.volume));
    if (base > 0) points.push({ date: rows[i].date, ratio: rows[i].volume / base });
  }
  return points;
}

/* ------------------------------- 期权 PCR ------------------------------- */

export interface PcrProduct {
  contracts: number;
  callVolume: number;
  putVolume: number;
  callOi: number;
  putOi: number;
  pcrV: number | null;
  pcrOI: number | null;
}

export interface PcrSnapshot {
  date: string;
  products: Partial<Record<'IO' | 'MO' | 'HO', PcrProduct>>;
}

function parsePcrCsv(text: string, date: string): PcrSnapshot | null {
  const acc: Record<string, { cv: number; pv: number; coi: number; poi: number; n: number }> = {};
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split(',');
    if (fields.length < 7) continue;
    const code = (fields[0] ?? '').trim();
    const match = code.match(/^(IO|MO|HO)\d{3,4}-([CP])-/);
    if (!match) continue;
    const product = match[1];
    const kind = match[2];
    const volume = Number(fields[4]);
    const oi = Number(fields[6]);
    if (!Number.isFinite(volume) || !Number.isFinite(oi)) continue;
    const entry = acc[product] ?? { cv: 0, pv: 0, coi: 0, poi: 0, n: 0 };
    if (kind === 'C') {
      entry.cv += volume;
      entry.coi += oi;
    } else {
      entry.pv += volume;
      entry.poi += oi;
    }
    entry.n += 1;
    acc[product] = entry;
  }

  const products: PcrSnapshot['products'] = {};
  for (const product of ['IO', 'MO', 'HO'] as const) {
    const entry = acc[product];
    if (!entry || entry.n === 0) continue;
    products[product] = {
      contracts: entry.n,
      callVolume: entry.cv,
      putVolume: entry.pv,
      callOi: entry.coi,
      putOi: entry.poi,
      pcrV: entry.cv > 0 ? round(entry.pv / entry.cv, 4) : null,
      pcrOI: entry.coi > 0 ? round(entry.poi / entry.coi, 4) : null,
    };
  }
  return Object.keys(products).length > 0 ? { date, products } : null;
}

let pcrMemo: { at: number; value: PcrSnapshot | null } | null = null;
let pcrLoading: Promise<PcrSnapshot | null> | null = null;

/** 中金所每日行情：优先今天，休市则回退到最近交易日（最多 10 天） */
export async function fetchPcrSnapshot(): Promise<PcrSnapshot | null> {
  if (pcrMemo && Date.now() - pcrMemo.at < 10 * 60_000) return pcrMemo.value;
  if (pcrLoading) return pcrLoading;
  pcrLoading = (async () => {
    const started = Date.now();
    for (let back = 0; back <= 10; back += 1) {
      if (Date.now() - started > 12_000) break;
      const date = shanghaiDate(-back);
      const compact = date.replace(/-/g, '');
      const url = `http://www.cffex.com.cn/sj/hqsj/rtj/${compact.slice(0, 6)}/${compact.slice(6, 8)}/${compact}_1.csv`;
      try {
        const text = await requestText(url, { encoding: 'gbk', timeout: 6_000, retries: 0 });
        const parsed = parsePcrCsv(text, date);
        if (parsed) {
          pcrMemo = { at: Date.now(), value: parsed };
          return parsed;
        }
      } catch {
        // 非交易日 / 当日文件尚未生成：继续向前找
      }
    }
    pcrMemo = { at: Date.now(), value: null };
    return null;
  })().finally(() => {
    pcrLoading = null;
  });
  return pcrLoading;
}

/* ------------------------------- 信用利差 ------------------------------- */

export interface CreditSnapshot {
  date: string;
  gov10y: number;
  aaa10y: number;
  spreadBp: number;
}

function parseCreditHtml(html: string): CreditSnapshot[] {
  const map = new Map<string, { gov?: number; aaa?: number }>();
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) =>
      cell[1].replace(/<[^>]+>/g, '').trim(),
    );
    if (cells.length < 10) continue;
    const name = cells[0];
    const date = cells[1];
    if (!/^20\d\d-\d\d-\d\d$/.test(date)) continue;
    const tenYear = Number(cells[8]);
    if (!Number.isFinite(tenYear) || tenYear <= 0) continue;
    const entry = map.get(date) ?? {};
    if (name.includes('国债')) entry.gov = tenYear;
    else if (name.includes('中短期票据')) entry.aaa = tenYear;
    map.set(date, entry);
  }

  const rows: CreditSnapshot[] = [];
  for (const [date, entry] of map) {
    if (!entry.gov || !entry.aaa) continue;
    rows.push({
      date,
      gov10y: entry.gov,
      aaa10y: entry.aaa,
      spreadBp: round((entry.aaa - entry.gov) * 100, 2),
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

let creditMemo: { at: number; value: CreditSnapshot | null } | null = null;
let creditLoading: Promise<CreditSnapshot | null> | null = null;

/** 中债近 45 天查询：只为拿到最新日终值；长期分位由落盘历史提供，避免每次拉一年 */
export async function fetchCreditSnapshot(): Promise<CreditSnapshot | null> {
  if (creditMemo) {
    const age = Date.now() - creditMemo.at;
    if (creditMemo.value ? age < 30 * 60_000 : age < 3 * 60_000) return creditMemo.value;
  }
  if (creditLoading) return creditLoading;
  creditLoading = (async () => {
    const url =
      'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery' +
      `?startDate=${shanghaiDate(-45)}&endDate=${shanghaiDate(0)}&gjqx=0&locale=cn_ZH&qxId=ycqx`;
    try {
      const html = await requestText(url, {
        timeout: 15_000,
        retries: 0,
        referer: 'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/more?locale=cn_ZH',
      });
      const rows = parseCreditHtml(html);
      const latest = lastValue(rows) ?? null;
      creditMemo = { at: Date.now(), value: latest };
      return latest;
    } catch (error) {
      console.warn('[risk] 中债信用利差刷新失败', error);
      creditMemo = { at: Date.now(), value: null };
      return null;
    }
  })().finally(() => {
    creditLoading = null;
  });
  return creditLoading;
}

/* ------------------------------- 历史落盘 ------------------------------- */

const DAILY_FILE = join(DATA_DIR, 'risk-daily.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_DAILY_FILE = join(tmpdir(), 'a-market-risk-daily.json');
const PCR_SEED = fileURLToPath(new URL('../../../data/pcr-io-history.json', import.meta.url));
const CREDIT_SEED = fileURLToPath(new URL('../../../data/credit-spread-history.json', import.meta.url));

interface RiskDailyRecord {
  date: string;
  generatedAt: string;
  state: RiskState;
  scores: Partial<Record<RiskAxisKey, number | null>>;
  limitDownShare: number | null;
  pcrV: number | null;
  creditSpreadBp: number | null;
  /** 原始读数：后续要补广度/拥挤/杠杆的历史回测，必须存原始值而不是只存分数 */
  raw: {
    up: number;
    down: number;
    flat: number;
    limitUp: number;
    limitDown: number;
    broken: number;
    maxBoard: number;
    turnover: number;
    turnoverMa5: number;
    medianGap: number;
    concentration: number | null;
    marginBalance: number | null;
    marginGrowth20: number | null;
  };
}

interface PcrSeedRow {
  date: string;
  pcrV: number;
}

interface CreditSeedRow {
  date: string;
  spreadBp: number;
}

let pcrSeedCache: PcrSeedRow[] | null = null;
let creditSeedCache: CreditSeedRow[] | null = null;

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function pcrSeed(): Promise<PcrSeedRow[]> {
  if (!pcrSeedCache) {
    pcrSeedCache = await readJson<PcrSeedRow[]>(PCR_SEED, []);
  }
  return pcrSeedCache;
}

async function creditSeed(): Promise<CreditSeedRow[]> {
  if (!creditSeedCache) {
    creditSeedCache = await readJson<CreditSeedRow[]>(CREDIT_SEED, []);
  }
  return creditSeedCache;
}

function isDailyRecord(value: unknown): value is RiskDailyRecord {
  return Boolean(value) && typeof (value as RiskDailyRecord).date === 'string';
}

async function readDailyFile(path: string): Promise<RiskDailyRecord[]> {
  const parsed = await readJsonFile<unknown>(path);
  return Array.isArray(parsed) ? parsed.filter(isDailyRecord) : [];
}

async function readDaily(): Promise<RiskDailyRecord[]> {
  const rows = await readDailyFile(DAILY_FILE);
  if (rows.length > 0) return rows;
  // 迁移旧版落盘：临时目录文件可能被系统清理，但仍存在时先救回来
  const legacy = await readDailyFile(LEGACY_DAILY_FILE);
  if (legacy.length > 0) {
    await writeJsonAtomic(DAILY_FILE, legacy).catch(() => undefined);
    return legacy;
  }
  return rows;
}

async function writeDaily(record: RiskDailyRecord): Promise<RiskDailyRecord[]> {
  const rows = (await readDaily()).filter((row) => row.date !== record.date);
  rows.push(record);
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const trimmed = rows.slice(-260);
  try {
    await writeJsonAtomic(DAILY_FILE, trimmed);
  } catch {
    // 落盘失败不影响本次读数；下次请求继续尝试
  }
  return trimmed;
}

/** 期权 PCR 分位：种子历史（研究缓存，2019-12 起）+ 本机每日落盘 */
async function pcrPercentile(date: string, value: number): Promise<number | null> {
  const [seed, daily] = await Promise.all([pcrSeed(), readDaily()]);
  const rows = [
    ...seed.map((row) => ({ date: row.date, value: row.pcrV })),
    ...daily
      .filter((row) => typeof row.pcrV === 'number')
      .map((row) => ({ date: row.date, value: row.pcrV as number })),
  ]
    .filter((row) => row.date < date)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (rows.length < 120) return null;
  const history = rows.slice(-252).map((row) => row.value);
  return round(percentileRank(history, value), 1);
}

async function creditSeries(): Promise<Array<{ date: string; value: number }>> {
  const [seed, daily] = await Promise.all([creditSeed(), readDaily()]);
  return [
    ...seed.map((row) => ({ date: row.date, value: row.spreadBp })),
    ...daily
      .filter((row) => typeof row.creditSpreadBp === 'number')
      .map((row) => ({ date: row.date, value: row.creditSpreadBp as number })),
  ].sort((a, b) => a.date.localeCompare(b.date));
}

async function creditPercentile(date: string, value: number): Promise<number | null> {
  const history = (await creditSeries()).filter((row) => row.date < date).slice(-252).map((row) => row.value);
  if (history.length < 120) return null;
  return round(percentileRank(history, value), 1);
}

async function creditChange20(date: string, value: number): Promise<number | null> {
  const history = (await creditSeries()).filter((row) => row.date < date);
  if (history.length < 21) return null;
  return round(value - history[history.length - 21].value, 2);
}

/* ------------------------------- 轴构造 ------------------------------- */

function subSignal(input: RiskSubSignal): RiskSubSignal {
  return input;
}

function makeAxis(input: {
  key: RiskAxisKey;
  name: string;
  score: number | null;
  scoreBasis: string;
  validation: RiskAxis['validation'];
  headline: string;
  detail: string;
  asOf: string | null;
  source: string;
  subSignals: RiskSubSignal[];
}): RiskAxis {
  return {
    ...input,
    state: riskStateFromScore(input.score),
  };
}

function makeObservation(input: {
  key: string;
  name: string;
  score: number | null;
  scoreBasis: string;
  validation: RiskObservation['validation'];
  headline: string;
  detail: string;
  asOf: string | null;
  source: string;
  subSignals: RiskSubSignal[];
}): RiskObservation {
  return {
    ...input,
    state: riskStateFromScore(input.score),
  };
}

/* ------------------------------- 主装配 ------------------------------- */

export interface RiskBuildInputs {
  overview: MarketOverview;
  stocks: SinaStock[];
  hs300: DailyBar[];
  shBars: DailyBar[];
  szBars: DailyBar[];
  liquidity: EmLiquidity | null;
  pcr: PcrSnapshot | null;
  credit: CreditSnapshot | null;
  session: SessionState;
  sessionLabel: string;
}

export async function buildRiskPayload(inputs: RiskBuildInputs): Promise<RiskPayload> {
  const generatedAt = new Date().toISOString();
  const { overview, stocks, hs300, shBars, szBars, liquidity, session } = inputs;
  const breadth = overview.breadth;
  const active = stocks.filter(
    (stock) => (stock.volume > 0 || stock.price > 0) && !/^(4|8|92)/.test(stock.code),
  );
  const total = breadth.up + breadth.down + breadth.flat;
  const limitDownShare = total > 0 ? breadth.limitDown / total : null;
  const indexChange = overview.indices.find((item) => item.code === '000300')?.changePct ?? 0;
  const medianChange = active.length > 0 ? median(active.map((stock) => stock.changePct)) : 0;
  const medianGap = medianChange - indexChange;

  /* 波动 */
  const volSeries = realizedVolSeries(hs300);
  const volCurrent = lastValue(volSeries.points);
  const volPercentile = percentileOf(volSeries.points);
  const volAxis = makeAxis({
    key: 'volatility',
    name: '波动',
    score: volPercentile,
    scoreBasis: '252日分位',
    validation: 'validated_state',
    headline: volCurrent
      ? `沪深300 20日已实现波动 ${round(volCurrent.value, 1)}% · 分位 ${volPercentile ?? '—'}`
      : '沪深300 日K不足，暂无法计算波动分位',
    detail:
      '同步状态轴：高波动能确认压力，但不领先。回测 -5% AUC 0.553 / lift 1.01；高波动状态内综合 AUC 0.483。',
    asOf: volCurrent ? isoDay(volCurrent.date) : null,
    source: '腾讯行情 · 沪深300 日K',
    subSignals: [
      subSignal({
        key: 'vol20',
        label: '20日已实现波动',
        value: volCurrent ? round(volCurrent.value, 2) : null,
        unit: '%',
        percentile: volPercentile,
        asOf: volCurrent ? isoDay(volCurrent.date) : null,
        source: '沪深300 日K',
      }),
      subSignal({
        key: 'index-change',
        label: '沪深300 当日涨跌',
        value: round(indexChange, 2),
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '腾讯行情',
      }),
    ],
  });

  /* 趋势 */
  const trend = trendSeries(hs300);
  const trendCurrent = lastValue(trend.points);
  const drawdownRisk = trend.points.map((point) => -point.drawdown);
  const maRisk = trend.points.map((point) => -point.maDistance);
  const ddPercentile =
    trendCurrent && drawdownRisk.length > 121
      ? round(percentileRank(drawdownRisk.slice(-253, -1), -trendCurrent.drawdown), 1)
      : null;
  const maPercentile =
    trendCurrent && maRisk.length > 121
      ? round(percentileRank(maRisk.slice(-253, -1), -trendCurrent.maDistance), 1)
      : null;
  const trendScore =
    ddPercentile !== null && maPercentile !== null ? round(ddPercentile * 0.6 + maPercentile * 0.4, 1) : null;
  const trendAxis = makeAxis({
    key: 'trend',
    name: '趋势',
    score: trendScore,
    scoreBasis: '回撤合成分位',
    validation: 'observation',
    headline: trendCurrent
      ? `距60日高点 ${round(trendCurrent.drawdown, 1)}% · 距MA60 ${round(trendCurrent.maDistance, 1)}%`
      : '沪深300 日K不足，暂无法计算趋势位置',
    detail: '回测无区分度（AUC 0.551 / lift 1.15）；只描述趋势位置，不作为触发条件。',
    asOf: trendCurrent ? isoDay(trendCurrent.date) : null,
    source: '腾讯行情 · 沪深300 日K',
    subSignals: [
      subSignal({
        key: 'drawdown60',
        label: '距60日高点',
        value: trendCurrent ? round(trendCurrent.drawdown, 2) : null,
        unit: '%',
        percentile: ddPercentile,
        asOf: trendCurrent ? isoDay(trendCurrent.date) : null,
        source: '沪深300 日K',
      }),
      subSignal({
        key: 'ma60',
        label: '距MA60',
        value: trendCurrent ? round(trendCurrent.maDistance, 2) : null,
        unit: '%',
        percentile: maPercentile,
        asOf: trendCurrent ? isoDay(trendCurrent.date) : null,
        source: '沪深300 日K',
      }),
    ],
  });

  /* 广度 */
  const upShare = total > 0 ? breadth.up / total : null;
  const advScore = upShare !== null ? (1 - upShare) * 100 : null;
  const limitDownScore = limitDownShare !== null ? clamp((limitDownShare / 0.01) * 100) : null;
  const gapScore = clamp((-medianGap / 3) * 100);
  const breadthScore =
    advScore !== null && limitDownScore !== null ? round(advScore * 0.5 + limitDownScore * 0.25 + gapScore * 0.25, 1) : null;
  const breadthAxis = makeAxis({
    key: 'breadth',
    name: '广度',
    score: breadthScore,
    scoreBasis: '日内合成分',
    validation: 'not_backtestable',
    headline:
      upShare !== null
        ? `上涨占比 ${round(upShare * 100, 1)}% · 跌停 ${breadth.limitDown} 家 · 中位数−指数 ${round(medianGap, 2)}pp`
        : '全市场快照不可用',
    detail: '尚未落盘历史宽度序列，未做回测；只描述当日赚钱效应，不参与「已验证」结论。',
    asOf: overview.asOf,
    source: '新浪全市场快照 · 东财涨停池',
    subSignals: [
      subSignal({
        key: 'up-share',
        label: '上涨占比',
        value: upShare !== null ? round(upShare * 100, 1) : null,
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '新浪全市场快照',
      }),
      subSignal({
        key: 'limit-down-share',
        label: '跌停占比',
        value: limitDownShare !== null ? round(limitDownShare * 100, 2) : null,
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '新浪快照 + 涨跌停规则',
      }),
      subSignal({
        key: 'median-gap',
        label: '个股中位数 − 沪深300',
        value: round(medianGap, 2),
        unit: 'pp',
        percentile: null,
        asOf: overview.asOf,
        source: '新浪快照 · 腾讯指数',
        note: '负值表示指数被权重股支撑，个股体感更弱',
      }),
      subSignal({
        key: 'advance',
        label: '涨 / 跌家数',
        value: breadth.up,
        unit: `家 / ${breadth.down}`,
        percentile: null,
        asOf: overview.asOf,
        source: '新浪全市场快照',
      }),
    ],
  });

  /* 量能 */
  const volumes = volumeTotals(shBars, szBars);
  const ratioSeries = volumeRatioSeries(volumes);
  const latestVolume = lastValue(volumes);
  const today = shanghaiDate(0);
  const lastIsToday = latestVolume?.date === today;
  const progress = sessionProgress(session);
  let volumeRatio: number | null = null;
  let volumePercentile: number | null = null;
  let volumeAsOf: string | null = latestVolume ? isoDay(latestVolume.date) : null;
  let volumeNote = '';
  if (volumes.length >= 22) {
    if (lastIsToday && progress > 0 && progress < 1) {
      const base = average(volumes.slice(-21, -1).map((row) => row.volume));
      volumeRatio = base > 0 ? latestVolume!.volume / progress / base : null;
      volumeNote = '盘中按已交易时段折算为全日口径';
    } else if (lastIsToday && progress === 0 && volumes.length >= 23) {
      const completed = volumes[volumes.length - 2];
      const base = average(volumes.slice(-22, -2).map((row) => row.volume));
      volumeRatio = base > 0 ? completed.volume / base : null;
      volumeAsOf = isoDay(completed.date);
      volumeNote = '盘前，展示上一交易日完整量能';
    } else {
      const base = average(volumes.slice(-21, -1).map((row) => row.volume));
      volumeRatio = base > 0 ? latestVolume!.volume / base : null;
    }
    const history = ratioSeries.slice(-253, -1).map((point) => point.ratio);
    if (volumeRatio !== null && history.length >= 120) volumePercentile = round(percentileRank(history, volumeRatio), 1);
  }
  const volumeScore =
    volumePercentile ?? (breadth.turnoverMa5 > 0 ? clamp(50 + (breadth.turnover / breadth.turnoverMa5 - 1) * 50) : null);
  const volumeAxis = makeAxis({
    key: 'volume',
    name: '量能',
    score: volumeScore,
    scoreBasis: volumePercentile !== null ? '252日分位' : '5日均额比',
    validation: 'observation',
    headline:
      breadth.turnover > 0
        ? `成交额 ${(breadth.turnover / 10000).toFixed(2)} 万亿 · ${breadth.turnoverMa5 > 0 ? `5日均 ${(breadth.turnoverMa5 / 10000).toFixed(2)} 万亿` : '5日均暂缺'}`
        : '全市场成交额暂缺',
    detail: '回测无区分度（AUC 0.515 / lift 1.01）；放量既可能是进攻，也可能是出清，需结合价格与广度。',
    asOf: volumeAsOf,
    source: '腾讯指数日K · 新浪全市场成交额',
    subSignals: [
      subSignal({
        key: 'turnover',
        label: '全市场成交额',
        value: breadth.turnover > 0 ? round(breadth.turnover, 1) : null,
        unit: '亿元',
        percentile: null,
        asOf: overview.asOf,
        source: '新浪全市场快照',
      }),
      subSignal({
        key: 'turnover-ma5',
        label: '5日平均成交额',
        value: breadth.turnoverMa5 > 0 ? round(breadth.turnoverMa5, 1) : null,
        unit: '亿元',
        percentile: null,
        asOf: overview.asOf,
        source: '腾讯指数日K估算',
      }),
      subSignal({
        key: 'volume-ratio',
        label: '指数量能 / 20日均量',
        value: volumeRatio !== null ? round(volumeRatio, 2) : null,
        unit: '倍',
        percentile: volumePercentile,
        asOf: volumeAsOf,
        source: '上证指数 + 深证综指日K',
        note: volumeNote || undefined,
      }),
    ],
  });

  /* 杠杆 */
  const marginHistory = liquidity?.marginHistory ?? [];
  const latestMargin = lastValue(marginHistory);
  const marginPercentile =
    marginHistory.length >= 21 && latestMargin
      ? round(percentileRank(marginHistory.slice(0, -1).map((point) => point.balance), latestMargin.balance), 1)
      : null;
  const marginGrowth20 =
    marginHistory.length >= 21 && latestMargin
      ? round((latestMargin.balance / marginHistory[marginHistory.length - 21].balance - 1) * 100, 2)
      : null;
  const leverageAxis = makeAxis({
    key: 'leverage',
    name: '杠杆',
    score: marginPercentile,
    scoreBasis: '60日分位',
    validation: 'observation',
    headline: latestMargin
      ? `两融余额 ${(latestMargin.balance / 10000).toFixed(2)} 万亿 · 20日 ${marginGrowth20 !== null && marginGrowth20 >= 0 ? '+' : ''}${marginGrowth20 ?? '—'}%`
      : '两融数据暂不可用',
    detail: '回测方向反向（AUC 0.516 / lift 0.53）：高杠杆日未来回撤反而更低，因此只描述位置，不当作压力触发。',
    asOf: liquidity?.date ? `${liquidity.date}T15:00:00+08:00` : null,
    source: '东方财富 · 沪深两融历史',
    subSignals: [
      subSignal({
        key: 'margin-balance',
        label: '两融余额',
        value: latestMargin ? round(latestMargin.balance / 10000, 4) : null,
        unit: '万亿元',
        percentile: marginPercentile,
        asOf: liquidity?.date ? `${liquidity.date}T15:00:00+08:00` : null,
        source: '东财 RPTA_RZRQ_LSHJ',
      }),
      subSignal({
        key: 'margin-growth',
        label: '两融余额 20日增速',
        value: marginGrowth20,
        unit: '%',
        percentile: null,
        asOf: liquidity?.date ? `${liquidity.date}T15:00:00+08:00` : null,
        source: '东财两融历史',
      }),
      subSignal({
        key: 'northbound',
        label: '北向成交额',
        value: liquidity?.northboundTurnover ?? null,
        unit: '亿元',
        percentile: null,
        asOf: liquidity?.date ? `${liquidity.date}T15:00:00+08:00` : null,
        source: '东财互联互通历史',
        note: '成交总额，不是净流入',
      }),
    ],
  });

  /* 拥挤 */
  const limitUpShare = total > 0 ? breadth.limitUp / total : null;
  const sealRate = breadth.limitUp + breadth.broken > 0 ? (breadth.limitUp / (breadth.limitUp + breadth.broken)) * 100 : null;
  const sectorTurnover = overview.sectors.filter((sector) => sector.turnover > 0).map((sector) => sector.turnover);
  const sectorTotal = sectorTurnover.reduce((sum, value) => sum + value, 0);
  const top5 = [...sectorTurnover].sort((a, b) => b - a).slice(0, 5).reduce((sum, value) => sum + value, 0);
  const concentration = sectorTotal > 0 ? (top5 / sectorTotal) * 100 : null;
  const limitUpScore = limitUpShare !== null ? clamp((limitUpShare / 0.02) * 100) : null;
  const boardScore = clamp((breadth.maxBoard / 8) * 100);
  const sealScore = sealRate ?? 0;
  const concentrationScore = concentration !== null ? clamp(((concentration - 20) / 40) * 100) : null;
  const crowdingScore =
    limitUpScore !== null && concentrationScore !== null
      ? round(limitUpScore * 0.35 + boardScore * 0.25 + sealScore * 0.2 + concentrationScore * 0.2, 1)
      : null;
  const crowdingAxis = makeAxis({
    key: 'crowding',
    name: '拥挤',
    score: crowdingScore,
    scoreBasis: '日内合成分',
    validation: 'not_backtestable',
    headline:
      limitUpShare !== null
        ? `涨停占比 ${round(limitUpShare * 100, 2)}% · 最高 ${breadth.maxBoard} 连板 · 行业CR5 ${concentration !== null ? round(concentration, 1) : '—'}%`
        : '涨停池/行业集中度暂不可用',
    detail: '未回测：项目尚无历史涨停、封板率与行业集中度序列。拥挤只说明交易集中，不等同于下跌风险。',
    asOf: overview.asOf,
    source: '东财涨停池 · 新浪行业成交额',
    subSignals: [
      subSignal({
        key: 'limit-up-share',
        label: '涨停占比',
        value: limitUpShare !== null ? round(limitUpShare * 100, 2) : null,
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '东财涨停池',
      }),
      subSignal({
        key: 'max-board',
        label: '最高连板',
        value: breadth.maxBoard,
        unit: '板',
        percentile: null,
        asOf: overview.asOf,
        source: '东财涨停池',
      }),
      subSignal({
        key: 'seal-rate',
        label: '封板率',
        value: sealRate !== null ? round(sealRate, 1) : null,
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '涨停池 / 炸板池',
      }),
      subSignal({
        key: 'sector-cr5',
        label: '行业成交额 CR5',
        value: concentration !== null ? round(concentration, 1) : null,
        unit: '%',
        percentile: null,
        asOf: overview.asOf,
        source: '行业成交额',
      }),
    ],
  });

  const axes = [volAxis, trendAxis, breadthAxis, volumeAxis, leverageAxis, crowdingAxis];
  const highAxes = axes.filter((axis) => axis.score !== null && axis.score >= 75);
  const state = classifyRiskState({
    volatility: volAxis.score,
    breadth: breadthAxis.score,
    highCount: highAxes.length,
    limitDownShare,
  });
  const available = axes.filter((axis) => axis.score !== null).length;

  /* 观察项：PCR */
  const pcr = inputs.pcr;
  const pcrProductKey = pcr?.products.IO ? 'IO' : pcr?.products.MO ? 'MO' : pcr?.products.HO ? 'HO' : null;
  const pcrProduct = pcrProductKey ? pcr!.products[pcrProductKey] : undefined;
  const pcrDate = pcr?.date ?? null;
  const pcrValue = pcrProduct?.pcrV ?? null;
  const pcrScore = pcr && pcrValue !== null ? await pcrPercentile(pcr.date, pcrValue) : null;
  const pcrObservation = makeObservation({
    key: 'pcr',
    name: `期权 PCR${pcrProductKey ? `（${pcrProductKey}）` : ''}`,
    score: pcrScore,
    scoreBasis: '252日分位',
    validation: 'observation',
    headline: pcrProduct
      ? `${pcrProductKey} PCR(V) ${pcrProduct.pcrV ?? '—'} · PCR(OI) ${pcrProduct.pcrOI ?? '—'}`
      : '中金所期权数据暂不可用',
    detail: 'IO 样本内通过增量标准，但 IO/MO/HO 跨品种样本外 0/2 通过；只观察，不进入雷达评分。',
    asOf: pcrDate ? `${pcrDate}T15:00:00+08:00` : null,
    source: '中金所 · 股指期权每日行情',
    subSignals: pcrProduct
      ? [
          subSignal({
            key: 'pcr-v',
            label: 'PCR（成交量）',
            value: pcrProduct.pcrV,
            unit: '',
            percentile: pcrScore,
            asOf: pcrDate ? `${pcrDate}T15:00:00+08:00` : null,
            source: '中金所',
          }),
          subSignal({
            key: 'pcr-oi',
            label: 'PCR（持仓量）',
            value: pcrProduct.pcrOI,
            unit: '',
            percentile: null,
            asOf: pcrDate ? `${pcrDate}T15:00:00+08:00` : null,
            source: '中金所',
          }),
          subSignal({
            key: 'pcr-mo',
            label: 'MO PCR(V) 对照',
            value: pcr?.products.MO?.pcrV ?? null,
            unit: '',
            percentile: null,
            asOf: pcrDate ? `${pcrDate}T15:00:00+08:00` : null,
            source: '中金所',
          }),
          subSignal({
            key: 'pcr-ho',
            label: 'HO PCR(V) 对照',
            value: pcr?.products.HO?.pcrV ?? null,
            unit: '',
            percentile: null,
            asOf: pcrDate ? `${pcrDate}T15:00:00+08:00` : null,
            source: '中金所',
          }),
        ]
      : [],
  });

  /* 观察项：信用利差 */
  const credit = inputs.credit;
  const creditScore = credit ? await creditPercentile(credit.date, credit.spreadBp) : null;
  const creditChange = credit ? await creditChange20(credit.date, credit.spreadBp) : null;
  const creditObservation = makeObservation({
    key: 'credit',
    name: '信用利差',
    score: creditScore,
    scoreBasis: '252日分位',
    validation: 'observation',
    headline: credit ? `AAA 10Y − 国债 10Y ${credit.spreadBp}bp` : '中债收益率暂不可用',
    detail: '2011-2026 回测 -8% AUC 0.504 / ΔAUC -0.024，无增量；-10% 方向不稳，只观察。',
    asOf: credit ? `${credit.date}T15:00:00+08:00` : null,
    source: '中国债券信息网 · 中债收益率曲线',
    subSignals: credit
      ? [
          subSignal({
            key: 'credit-spread',
            label: '信用利差',
            value: credit.spreadBp,
            unit: 'bp',
            percentile: creditScore,
            asOf: `${credit.date}T15:00:00+08:00`,
            source: '中债',
          }),
          subSignal({
            key: 'credit-change',
            label: '20日变化',
            value: creditChange,
            unit: 'bp',
            percentile: null,
            asOf: `${credit.date}T15:00:00+08:00`,
            source: '中债',
          }),
          subSignal({
            key: 'gov10y',
            label: '国债 10Y',
            value: credit.gov10y,
            unit: '%',
            percentile: null,
            asOf: `${credit.date}T15:00:00+08:00`,
            source: '中债',
          }),
          subSignal({
            key: 'aaa10y',
            label: 'AAA 中短期票据 10Y',
            value: credit.aaa10y,
            unit: '%',
            percentile: null,
            asOf: `${credit.date}T15:00:00+08:00`,
            source: '中债',
          }),
        ]
      : [],
  });

  const observations = [pcrObservation, creditObservation];

  /* 每日落盘 + 段式状态 */
  // 落盘日期用「市场数据日」而不是日历日：周末/节假日打开页面时，
  // 记录仍归到最近一个交易日，避免把周日当成新的交易日。
  const snapshotDate = hs300.length > 0 ? hs300[hs300.length - 1].date : overview.asOf.slice(0, 10);
  const previousDaily = (await readDaily()).filter((row) => row.date < snapshotDate);
  const todayRecord: RiskDailyRecord = {
    date: snapshotDate,
    generatedAt,
    state,
    scores: Object.fromEntries(axes.map((axis) => [axis.key, axis.score])) as Partial<Record<RiskAxisKey, number | null>>,
    limitDownShare,
    pcrV: pcrValue,
    creditSpreadBp: credit?.spreadBp ?? null,
    raw: {
      up: breadth.up,
      down: breadth.down,
      flat: breadth.flat,
      limitUp: breadth.limitUp,
      limitDown: breadth.limitDown,
      broken: breadth.broken,
      maxBoard: breadth.maxBoard,
      turnover: breadth.turnover,
      turnoverMa5: breadth.turnoverMa5,
      medianGap,
      concentration,
      marginBalance: latestMargin?.balance ?? null,
      marginGrowth20,
    },
  };
  const savedDaily = await writeDaily(todayRecord);

  const historyPoints: RiskHistoryPoint[] = savedDaily.slice(-20).map((row) => ({
    date: row.date,
    state: row.state,
    scores: row.scores,
  }));

  const episode = buildEpisode({
    axes,
    limitDownShare,
    history: savedDaily,
    today: snapshotDate,
  });

  const missing = axes.filter((axis) => axis.score === null).map((axis) => axis.name);
  const summary = buildSummary(state, highAxes.map((axis) => axis.name), available);
  const headline = buildOverview({
    state,
    highNames: highAxes.map((axis) => axis.name),
    available,
    episode,
  });
  const focus = buildFocus({
    axes,
    missing,
    available,
    episode,
    daily: savedDaily,
    today: snapshotDate,
  });
  const source: SourceMeta = {
    provider: '腾讯行情 · 新浪财经 · 东财 · 中金所 · 中债',
    mode: 'mixed',
    asOf: generatedAt,
    note: `波动/趋势为沪深300日K；广度/拥挤为沪深A股当日快照；两融/中债为最新披露日；PCR ${pcr?.date ?? '不可用'}`,
  };

  return {
    version: RISK_MODEL_VERSION,
    generatedAt,
    session,
    sessionLabel: inputs.sessionLabel,
    state,
    stateLabel: RISK_STATE_LABEL[state],
    summary,
    overview: headline,
    focus,
    coverage: { available, total: axes.length, missing },
    highAxes: highAxes.map((axis) => ({ key: axis.key, name: axis.name, score: axis.score })),
    axes,
    observations,
    episode,
    caveats: RISK_CAVEATS,
    history: historyPoints,
    source,
  };
}

function buildSummary(state: RiskState, highNames: string[], available: number): string {
  if (available === 0) return '六轴均未取到有效读数，当前只能确认数据链路状态，不能判断市场压力。';
  const highText = highNames.length > 0 ? highNames.join('、') : '无';
  switch (state) {
    case 'capitulation':
      return `波动与跌停同时进入极值区间，市场处于出清式压力段；高位轴：${highText}。这是状态描述，不是见底信号。`;
    case 'stress':
      return `多维压力同时抬升，当前处于压力段；高位轴：${highText}。等待波动与广度同步回落再判断解除。`;
    case 'calm':
      return `高位轴仅 ${highNames.length} 个（${highText}），整体压力偏低；仍需观察广度能否持续改善。`;
    default:
      return `市场处于常态区间，高位轴：${highText}。没有形成多轴共振，继续按日跟踪。`;
  }
}

/** 首屏风险总览：一句话讲清当前状态，只做描述，不合成总分、不预测 */
function buildOverview(input: {
  state: RiskState;
  highNames: string[];
  available: number;
  episode: RiskEpisode;
}): string {
  const { state, highNames, available, episode } = input;
  if (available === 0) {
    return '六轴均未取到有效读数，当前无法判断市场压力，只能确认数据链路状态。';
  }
  const count = highNames.length;
  const highText = count > 0 ? highNames.join('、') : '无';
  const episodeText =
    episode.level === 'active'
      ? `压力段已连续 ${episode.confirmedDays} 个交易日`
      : episode.level === 'watch'
        ? '压力段今日新触发、尚待确认'
        : episode.level === 'release'
          ? '压力段处于解除观察中'
          : '压力段未触发';
  switch (state) {
    case 'capitulation':
      return `波动与跌停同时进入极值，六轴中 ${count} 个处于高位（${highText}），${episodeText}，市场处于出清式压力状态。`;
    case 'stress':
      return `六轴中 ${count} 个处于高位（${highText}），${episodeText}，市场处于压力状态。`;
    case 'calm':
      return count === 0
        ? `六轴没有轴进入高位，${episodeText}，整体压力偏低、处于平静状态。`
        : `六轴中仅 ${count} 个处于高位（${highText}），${episodeText}，整体压力偏低、处于平静状态。`;
    case 'normal':
      return `六轴中 ${count} 个处于高位（${highText}），${episodeText}，未形成多轴共振，市场处于常态。`;
    default:
      return '波动轴读数缺失，暂无法判定整体状态，当前仅展示可用轴读数。';
  }
}

/** 总览关注点：把「状态评判」之外值得注意的情况按优先级列出来 */
function buildFocus(input: {
  axes: RiskAxis[];
  missing: string[];
  available: number;
  episode: RiskEpisode;
  daily: RiskDailyRecord[];
  today: string;
}): string[] {
  const { axes, missing, available, episode, daily, today } = input;
  const items: string[] = [];

  if (missing.length > 0) {
    items.push(`数据缺口：${missing.join('、')}不可用（${available}/${axes.length} 轴可用）`);
  }

  if (episode.level === 'watch') items.push('压力段今日新触发，需下一交易日确认');
  else if (episode.level === 'release') items.push('压力段处于解除观察中，需连续 2 个交易日确认');

  const extreme = axes.filter((axis) => axis.score !== null && axis.score >= 90);
  if (extreme.length > 0) {
    items.push(`单轴极值：${extreme.map((axis) => `${axis.name} ${axis.score}`).join('、')}`);
  }

  const previous = daily
    .filter((row) => row.date < today)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  if (previous) {
    const jumps = axes
      .map((axis) => {
        const before = previous.scores[axis.key];
        if (axis.score === null || typeof before !== 'number') return null;
        return { name: axis.name, delta: axis.score - before };
      })
      .filter((item): item is { name: string; delta: number } => item !== null && Math.abs(item.delta) >= 15)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    if (jumps.length > 0) {
      items.push(
        `环比跳变：${jumps
          .slice(0, 2)
          .map((item) => `${item.name} ${item.delta > 0 ? '+' : ''}${item.delta.toFixed(1)}`)
          .join('、')}（较上一交易日）`,
      );
    }
  }

  return items.slice(0, 3);
}

/* ------------------------------- 段式预警 ------------------------------- */
function recordPressure(record: RiskDailyRecord): boolean {
  const vol = record.scores.volatility;
  const breadth = record.scores.breadth;
  const highCount = Object.values(record.scores).filter((score) => typeof score === 'number' && score >= 75).length;
  const limitDown = record.limitDownShare ?? 0;
  if (typeof vol === 'number' && vol >= 90 && limitDown >= 0.01) return true;
  if (highCount >= 3) return true;
  if (typeof vol === 'number' && vol >= 85) return true;
  return typeof vol === 'number' && typeof breadth === 'number' && vol >= 80 && breadth >= 75;
}

function buildEpisode(input: {
  axes: RiskAxis[];
  limitDownShare: number | null;
  history: RiskDailyRecord[];
  today: string;
}): RiskEpisode {
  const { axes, limitDownShare, history, today } = input;
  const vol = axes.find((axis) => axis.key === 'volatility')?.score ?? null;
  const breadth = axes.find((axis) => axis.key === 'breadth')?.score ?? null;
  const highAxes = axes.filter((axis) => axis.score !== null && axis.score >= 75);
  const limitDown = limitDownShare !== null ? round(limitDownShare * 100, 2) : null;
  const todayPressure =
    (vol !== null && vol >= 90 && (limitDownShare ?? 0) >= 0.01) ||
    highAxes.length >= 3 ||
    (vol !== null && vol >= 85) ||
    (vol !== null && breadth !== null && vol >= 80 && breadth >= 75);

  const previous = history.filter((row) => row.date < today);
  const previousPressure = previous.length > 0 ? recordPressure(previous[previous.length - 1]) : false;
  let confirmedDays = 0;
  if (todayPressure) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const row = history[i];
      if (row.date > today) continue;
      if (!recordPressure(row)) break;
      confirmedDays += 1;
    }
  }

  const triggers: string[] = [];
  if (vol !== null) triggers.push(`波动分位 ${vol}（≥80 关注）`);
  if (breadth !== null) triggers.push(`广度合成分 ${breadth}（≥75 关注）`);
  triggers.push(`高位轴 ${highAxes.length}/6（≥3 触发）`);
  if (limitDown !== null) triggers.push(`跌停占比 ${limitDown}%（≥1% 触发出清条件）`);

  const release = [
    '波动分位 < 70 且 广度合成分 < 60，连续 2 个交易日',
    '跌停占比 < 0.3% 且 高位轴 ≤ 1',
    '任一确认条件缺失时，只降级为「观察」，不立即宣布解除',
  ];

  if (todayPressure && previousPressure) {
    return {
      level: 'active',
      title: `压力段持续 · 第 ${Math.max(1, confirmedDays)} 个交易日`,
      detail: '压力组合仍在延续。段式规则只描述状态，不预测持续时间；解除需等待确认条件。',
      triggers,
      release,
      confirmedDays: Math.max(1, confirmedDays),
    };
  }
  if (todayPressure) {
    return {
      level: 'watch',
      title: '新触发 · 等待下一交易日确认',
      detail: '今天首次满足压力组合条件。按预注册规则，需下一交易日仍满足才确认成段。',
      triggers,
      release,
      confirmedDays: Math.max(1, confirmedDays),
    };
  }
  if (previousPressure) {
    return {
      level: 'release',
      title: '压力条件解除 · 观察确认中',
      detail: '上一交易日仍满足压力条件，今天不再满足。按规则观察 2 个交易日再判定解除。',
      triggers,
      release,
      confirmedDays: 0,
    };
  }
  return {
    level: 'none',
    title: '未触发段式压力',
    detail: '六轴没有形成压力组合。单轴高位只记录，不单独升级为风险事件。',
    triggers,
    release,
    confirmedDays: 0,
  };
}
