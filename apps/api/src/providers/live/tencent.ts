import type { IntradayPoint } from '@am/contracts';
import { mapLimit, requestJson, requestText, round } from './http';
import { ProviderError } from '../types';

/**
 * 腾讯行情适配。
 * - qt.gtimg.cn：GBK 实时报价（指数 / 个股）
 * - ifzq.gtimg.cn / proxy.finance.qq.com：分时、前复权日 K（web.ifzq 已返回 501）
 * - proxy.finance.qq.com：四档资金流（UTF-8 JSON）
 */

export interface TencentQuote {
  /** 带市场前缀，如 sh000001 / sz300308 */
  symbol: string;
  code: string;
  name: string;
  price: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  change: number;
  changePct: number;
  /** 成交量，手 */
  volume: number;
  /** 成交额，万元 */
  amountWan: number;
  turnoverRate: number;
  pe: number;
  pb: number;
  /** 流通市值，亿元 */
  floatCap: number;
  /** 总市值，亿元 */
  marketCap: number;
  /** yyyyMMddHHmmss */
  time: string;
}

export interface DailyBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  /** 成交量，手 */
  volume: number;
}

export interface MinuteSeries {
  date: string;
  points: IntradayPoint[];
}

export interface FundFlowSnapshot {
  mainNetIn: number;
  superFlow: number;
  bigFlow: number;
  normalFlow: number;
  smallFlow: number;
  history: { date: string; mainNetIn: number; price: number }[];
  fiveDay: { date: string; mainNetIn: number }[];
}

function toNumber(value: string | undefined, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 6 位代码 → 腾讯 symbol */
export function toTencentSymbol(code: string): string {
  const digits = code.replace(/\D/g, '').padStart(6, '0');
  // 北交所 920 段必须先于 9 开头判断，否则会被误映射为沪市
  if (/^(4|8|92)/.test(digits)) return `bj${digits}`;
  if (/^(6|9)/.test(digits)) return `sh${digits}`;
  return `sz${digits}`;
}

const QUOTE_BATCH = 50;

export async function getQuotes(symbols: readonly string[]): Promise<Map<string, TencentQuote>> {  const result = new Map<string, TencentQuote>();
  if (symbols.length === 0) return result;

  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += QUOTE_BATCH) batches.push(symbols.slice(i, i + QUOTE_BATCH));

  for (const batch of batches) {
    const text = await requestText(`https://qt.gtimg.cn/q=${batch.join(',')}`, {
      encoding: 'gbk',
      referer: 'https://gu.qq.com/',
    });
    for (const line of text.split(';')) {
      const match = line.match(/v_([a-z]{2,3}\d{6})="([^"]*)"/);
      if (!match) continue;
      const symbol = match[1];
      const fields = match[2].split('~');
      if (fields.length < 47) continue;
      const quote: TencentQuote = {
        symbol,
        code: fields[2] || symbol.slice(2),
        name: fields[1] || symbol,
        price: toNumber(fields[3]),
        prevClose: toNumber(fields[4]),
        open: toNumber(fields[5]),
        volume: toNumber(fields[6]),
        time: fields[30] ?? '',
        change: toNumber(fields[31]),
        changePct: toNumber(fields[32]),
        high: toNumber(fields[33]),
        low: toNumber(fields[34]),
        amountWan: toNumber(fields[37]),
        turnoverRate: toNumber(fields[38]),
        pe: toNumber(fields[39]),
        floatCap: toNumber(fields[44]),
        marketCap: toNumber(fields[45]),
        pb: toNumber(fields[46]),
      };
      result.set(symbol, quote);
    }
  }
  return result;
}

export interface RankedStock {
  code: string;
  name: string;
  price: number;
  change: number;
  changePct: number;
  /** 成交量，手 */
  volume: number;
  /** 成交额，万元 */
  amountWan: number;
  turnoverRate: number;
  pe: number;
  pb: number;
  /** 流通市值，亿元 */
  floatCap: number;
  /** 总市值，亿元 */
  marketCap: number;
}

interface RankResponse {
  data?: {
    total?: number;
    rank_list?: Record<string, string>[];
  };
}

const RANK_PAGE = 200;

/**
 * 腾讯 A 股榜单：全市场快照。
 * 盘前/集合竞价时新浪快照会重置为 0，该接口仍保留上一交易日收盘数据。
 */
function toRankedStock(row: Record<string, string>): RankedStock {
  const symbol = String(row.code ?? '');
  return {
    code: symbol.replace(/^[a-z]+/, ''),
    name: String(row.name ?? ''),
    price: toNumber(row.zxj),
    change: toNumber(row.zd),
    changePct: toNumber(row.zdf),
    volume: toNumber(row.volume),
    amountWan: toNumber(row.turnover),
    turnoverRate: toNumber(row.hsl),
    pe: toNumber(row.pe_ttm),
    pb: toNumber(row.pn),
    floatCap: toNumber(row.ltsz),
    marketCap: toNumber(row.zsz),
  };
}

export async function getRankedStocks(): Promise<RankedStock[]> {
  const pageUrl = (offset: number) =>
    `https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?_appver=11.17.0` +
    `&board_code=aStock&sort_type=price&direct=down&offset=${offset}&count=${RANK_PAGE}`;
  const first = await requestJson<RankResponse>(pageUrl(0), { referer: 'https://gu.qq.com/' });
  const total = toNumber(String(first.data?.total ?? 0));
  const pages = Math.max(1, Math.ceil(total / RANK_PAGE));
  const offsets = Array.from({ length: pages }, (_, index) => index * RANK_PAGE).slice(1);
  const rest = await mapLimit(offsets, 6, async (offset) => {
    const json = await requestJson<RankResponse>(pageUrl(offset), { referer: 'https://gu.qq.com/' });
    return json.data?.rank_list ?? [];
  });

  return [first.data?.rank_list ?? [], ...rest]
    .flat()
    .map(toRankedStock)
    .filter((stock) => stock.code.length === 6 && stock.name);
}

/**
 * 按成交额取前 count 只活跃股（单次请求）。
 * 用于计算同类 PE(TTM) 中位参考，避免把新浪静态 PE 与腾讯 TTM 混用。
 */
export async function getActiveStocks(count = 200): Promise<RankedStock[]> {
  const url =
    `https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?_appver=11.17.0` +
    `&board_code=aStock&sort_type=turnover&direct=down&offset=0&count=${count}`;
  const json = await requestJson<RankResponse>(url, { referer: 'https://gu.qq.com/' });
  return (json.data?.rank_list ?? [])
    .map(toRankedStock)
    .filter((stock) => stock.code.length === 6 && stock.name);
}

interface MinuteResponse {
  data?: Record<
    string,
    {
      data?: { data?: string[]; date?: string };
      qt?: Record<string, string[]>;
    }
  >;
}

export async function getMinute(symbol: string): Promise<MinuteSeries> {
  const json = await requestJson<MinuteResponse>(
    `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${symbol}`,
  );
  const payload = json.data?.[symbol]?.data;
  const rows = payload?.data ?? [];
  const points: IntradayPoint[] = [];
  let previousVolume = 0;
  let weightedPrice = 0;
  let tradedVolume = 0;

  for (const row of rows) {
    const [time, priceRaw, volumeRaw] = row.split(/\s+/);
    if (!time || time.length < 4) continue;
    const price = toNumber(priceRaw);
    const volume = toNumber(volumeRaw);
    if (price <= 0) continue;
    // 腾讯分时第三列是当日累计成交量：均价用增量计算，展示量也必须存增量，
    // 否则前端按“分钟量”绘制会得到一条全天单调抬升的阶梯。
    const increment = Math.max(0, volume - previousVolume);
    previousVolume = volume;
    weightedPrice += price * increment;
    tradedVolume += increment;
    const avg = tradedVolume > 0 ? weightedPrice / tradedVolume : price;
    points.push({
      t: `${time.slice(0, 2)}:${time.slice(2, 4)}`,
      price: round(price, 2),
      avg: round(avg, 2),
      volume: round(increment, 0),
    });
  }

  return { date: payload?.date ?? '', points };
}

interface KlineResponse {
  data?: Record<string, Record<string, string[][]>>;
}

const KLINE_ENDPOINTS = [
  'https://ifzq.gtimg.cn/appstock/app/fqkline/get',
  'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
];

/** 最新一根日 K 距今天数超过该阈值即视为停更数据；12 天可覆盖春节/国庆长假 */
const MAX_BAR_AGE_DAYS = 12;

function shanghaiToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function barAgeDays(date: string): number | null {
  const bar = Date.parse(`${date}T00:00:00+08:00`);
  const today = Date.parse(`${shanghaiToday()}T00:00:00+08:00`);
  if (!Number.isFinite(bar) || !Number.isFinite(today)) return null;
  return Math.round((today - bar) / 86_400_000);
}

export async function getKline(symbol: string, days = 260, fq: '' | 'qfq' = 'qfq'): Promise<DailyBar[]> {
  let lastError: unknown;
  let staleError: ProviderError | null = null;
  let best: DailyBar[] = [];
  // 部分标的（如北交所）在第一个接口只返回 1 根当日 K，需要继续尝试更完整的接口
  const enoughBars = Math.min(days, 20);
  for (const endpoint of KLINE_ENDPOINTS) {
    try {
      const url = `${endpoint}?param=${symbol},day,,,${days},${fq}`;
      const json = await requestJson<KlineResponse>(url);
      const bucket = json.data?.[symbol];
      if (!bucket) continue;
      const rows = bucket[`${fq}day`] ?? bucket.day ?? [];
      const bars: DailyBar[] = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 6) continue;
        bars.push({
          date: row[0],
          open: toNumber(row[1]),
          close: toNumber(row[2]),
          high: toNumber(row[3]),
          low: toNumber(row[4]),
          volume: toNumber(row[5]),
        });
      }
      if (bars.length === 0) continue;
      const lastDate = bars[bars.length - 1].date;
      const age = barAgeDays(lastDate);
      if (age !== null && age > MAX_BAR_AGE_DAYS) {
        staleError = new ProviderError(`K 线数据过期：最新 ${lastDate} · ${symbol}`, 503, 'DATA_STALE');
        continue;
      }
      if (bars.length > best.length) best = bars;
      if (bars.length >= enoughBars) return bars;
    } catch (error) {
      lastError = error;
    }
  }
  if (best.length > 0) return best;
  if (staleError) throw staleError;
  if (lastError) throw lastError;
  throw new ProviderError(`K 线数据为空：${symbol}`, 503, 'DATA_UNAVAILABLE');
}

interface FundResponse {
  data?: {
    todayFundFlow?: Record<string, string>;
    historyFundFlow?: { oneDayKlineList?: Record<string, string>[] };
    fiveDayFundFlow?: { DayMainNetInList?: Record<string, string>[] };
  };
}

export async function getFundFlow(symbol: string): Promise<FundFlowSnapshot | null> {
  const url =
    `https://proxy.finance.qq.com/cgi/cgi-bin/fundflow/hsfundtab?code=${symbol}` +
    '&type=todayFundFlow,historyFundFlow,fiveDayFundFlow,todayFundTrend&klineNeedDay=20';
  const json = await requestJson<FundResponse>(url);
  const today = json.data?.todayFundFlow ?? {};
  const history = json.data?.historyFundFlow?.oneDayKlineList ?? [];
  const fiveDay = json.data?.fiveDayFundFlow?.DayMainNetInList ?? [];

  // 部分标的（如北交所）接口成功但数据为空：按缺失处理，避免用 0 冒充“实时资金”
  const hasToday = Object.keys(today).length > 0;
  if (!hasToday && history.length === 0 && fiveDay.length === 0) return null;

  return {
    mainNetIn: toNumber(today.mainNetIn),
    superFlow: toNumber(today.superFlow),
    bigFlow: toNumber(today.bigFlow),
    normalFlow: toNumber(today.normalFlow),
    smallFlow: toNumber(today.smallFlow),
    history: history
      .map((row) => ({
        date: row.date ?? '',
        mainNetIn: toNumber(row.mainNetIn),
        price: toNumber(row.price),
      }))
      .filter((row) => row.date),
    fiveDay: fiveDay
      .map((row) => ({ date: row.date ?? '', mainNetIn: toNumber(row.mainNetIn) }))
      .filter((row) => row.date),
  };
}
