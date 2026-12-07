import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FUTURES_BACKFILL_DAYS,
  FUTURES_CAVEATS,
  FUTURES_HISTORY_LIMIT,
  FUTURES_MODEL_VERSION,
  FUTURES_PRODUCT_KEYS,
  FUTURES_PRODUCT_META,
  type FuturesBasisSnapshot,
  type FuturesContractRow,
  type FuturesPayload,
  type FuturesPositionSnapshot,
  type FuturesProduct,
  type FuturesProductKey,
  type FuturesSeat,
  type FuturesSeats,
  type FuturesTrendPoint,
  type SourceMeta,
} from '@am/contracts';
import { requestText, round } from './http';
import { DATA_DIR, readJsonFile, writeJsonAtomic } from './storage';
import { getKline, getQuotes } from './tencent';
import { ProviderError } from '../types';

/**
 * 股指期货多空持仓装配。
 *
 * 数据：
 * - 新浪期货主连 nf_IF0 / IH0 / IC0 / IM0：盘中报价、成交量、总持仓；
 * - 中金所日行情 CSV：收盘价、持仓变化、全合约矩阵（收盘后更新）；
 * - 中金所成交持仓排名 CSV：前 20 会员多空（日终）；
 * - 腾讯现货指数：计算基差与历史基差。
 *
 * 会员持仓历史只能逐日回填：首次访问把最近 20 个交易日写入本地，
 * 之后每天累加。回填在后台执行，接口先返回已有样本，避免首屏阻塞。
 */

const SINA_QUOTE_URL = 'https://hq.sinajs.cn/list=nf_IF0,nf_IH0,nf_IC0,nf_IM0';

const DAILY_FILE = join(DATA_DIR, 'futures-daily.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_DAILY_FILE = join(tmpdir(), 'a-market-futures-daily.json');

interface CffexQuote {
  contract: string;
  product: FuturesProductKey;
  month: string;
  open: number;
  high: number;
  low: number;
  volume: number;
  openInterest: number;
  oiChange: number;
  close: number;
  settle: number;
  prevSettle: number;
}

interface PositionRow {
  contract: string;
  longMember: string;
  longOi: number;
  longChange: number;
  shortMember: string;
  shortOi: number;
  shortChange: number;
}

interface DailyProductRecord {
  contract: string | null;
  close: number | null;
  openInterest: number | null;
  volume: number | null;
  longOi: number | null;
  shortOi: number | null;
  netShort: number | null;
  basisPct: number | null;
}

interface DailyRecord {
  date: string;
  generatedAt: string;
  products: Partial<Record<FuturesProductKey, DailyProductRecord>>;
}

/* ------------------------------- 时间工具 ------------------------------- */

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

function isWeekend(date: string): boolean {
  // 按日期字面量判断星期，避免 +08:00 零点换算到 UTC 前一日导致星期偏移
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function compactDate(date: string): string {
  return date.replace(/-/g, '');
}

function toNumber(raw: string | undefined): number {
  const value = Number((raw ?? '').trim());
  return Number.isFinite(value) ? value : 0;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/* ------------------------------- 合约到期 ------------------------------- */

/** 中金所股指期货最后交易日：合约月第三个周五 */
function daysToExpiry(contract: string, reference: string): number | null {
  const match = contract.match(/^(?:IF|IH|IC|IM)(\d{2})(\d{2})$/);
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const month = Number(match[2]);
  if (!(month >= 1 && month <= 12)) return null;

  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstFriday = 1 + ((5 - firstDow + 7) % 7);
  const expiry = Date.UTC(year, month - 1, firstFriday + 14);

  const ref = new Date(`${reference}T00:00:00+08:00`);
  const refUtc = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  const days = Math.round((expiry - refUtc) / 86_400_000);
  return days >= 0 ? days : null;
}

function annualized(basisPct: number | null, days: number | null): number | null {
  if (basisPct === null || days === null || days <= 0) return null;
  return round((basisPct * 365) / days, 2);
}

/* ------------------------------- 中金所行情 ------------------------------- */

async function fetchCffexQuotes(date: string): Promise<Map<string, CffexQuote> | null> {
  const compact = compactDate(date);
  const url = `http://www.cffex.com.cn/sj/hqsj/rtj/${compact.slice(0, 6)}/${compact.slice(6, 8)}/${compact}_1.csv`;
  try {
    const text = await requestText(url, { encoding: 'gbk', timeout: 12_000, retries: 0 });
    const rows = new Map<string, CffexQuote>();
    for (const line of text.split(/\r?\n/)) {
      const fields = line.split(',');
      if (fields.length < 12) continue;
      const contract = (fields[0] ?? '').trim();
      const match = contract.match(/^(IF|IH|IC|IM)(\d{4})$/);
      if (!match) continue;
      const close = toNumber(fields[8]);
      if (!(close > 0)) continue;
      rows.set(contract, {
        contract,
        product: match[1] as FuturesProductKey,
        month: match[2],
        open: toNumber(fields[1]),
        high: toNumber(fields[2]),
        low: toNumber(fields[3]),
        volume: toNumber(fields[4]),
        openInterest: toNumber(fields[6]),
        oiChange: toNumber(fields[7]),
        close,
        settle: toNumber(fields[9]),
        prevSettle: toNumber(fields[10]),
      });
    }
    return rows.size > 0 ? rows : null;
  } catch {
    return null;
  }
}

/** 从今天向前找最近一个有日行情文件的交易日 */
async function fetchLatestCffexQuotes(): Promise<{ date: string; rows: Map<string, CffexQuote> } | null> {
  for (let back = 0; back <= 12; back += 1) {
    const date = shanghaiDate(-back);
    if (isWeekend(date)) continue;
    const rows = await fetchCffexQuotes(date);
    if (rows) return { date, rows };
  }
  return null;
}

/* ------------------------------- 会员持仓 ------------------------------- */

const POSITION_TTL = 10 * 60_000;
const positionMemo = new Map<string, { at: number; rows: PositionRow[] | null }>();

async function loadPositionRows(date: string, product: FuturesProductKey): Promise<PositionRow[] | null> {
  const key = `${date}:${product}`;
  const hit = positionMemo.get(key);
  if (hit && (hit.rows !== null || Date.now() - hit.at < POSITION_TTL)) return hit.rows;

  const compact = compactDate(date);
  const url = `http://www.cffex.com.cn/sj/ccpm/${compact.slice(0, 6)}/${compact.slice(6, 8)}/${product}_1.csv`;
  try {
    const text = await requestText(url, { encoding: 'gbk', timeout: 12_000, retries: 0 });
    const rows: PositionRow[] = [];
    for (const line of text.split(/\r?\n/)) {
      const fields = line.split(',');
      if (fields.length < 12) continue;
      if (!/^\d{8}$/.test((fields[0] ?? '').trim())) continue;
      const contract = (fields[1] ?? '').trim();
      if (!contract.startsWith(product)) continue;
      rows.push({
        contract,
        longMember: (fields[6] ?? '').trim(),
        longOi: toNumber(fields[7]),
        longChange: toNumber(fields[8]),
        shortMember: (fields[9] ?? '').trim(),
        shortOi: toNumber(fields[10]),
        shortChange: toNumber(fields[11]),
      });
    }
    const value = rows.length > 0 ? rows : null;
    positionMemo.set(key, { at: Date.now(), rows: value });
    return value;
  } catch {
    positionMemo.set(key, { at: Date.now(), rows: null });
    return null;
  }
}

function summarizePositions(
  rows: PositionRow[],
  contract: string,
  date: string,
): { position: FuturesPositionSnapshot; seats: FuturesSeats } | null {
  const scoped = rows.filter((row) => row.contract === contract);
  if (scoped.length === 0) return null;

  const longOi = sum(scoped.map((row) => row.longOi));
  const shortOi = sum(scoped.map((row) => row.shortOi));
  const longChange = sum(scoped.map((row) => row.longChange));
  const shortChange = sum(scoped.map((row) => row.shortChange));
  const netShort = shortOi - longOi;

  const longSeats: FuturesSeat[] = scoped
    .filter((row) => row.longOi > 0)
    .sort((a, b) => b.longOi - a.longOi)
    .slice(0, 10)
    .map((row, index) => ({ rank: index + 1, member: row.longMember, oi: row.longOi, change: row.longChange }));
  const shortSeats: FuturesSeat[] = scoped
    .filter((row) => row.shortOi > 0)
    .sort((a, b) => b.shortOi - a.shortOi)
    .slice(0, 10)
    .map((row, index) => ({ rank: index + 1, member: row.shortMember, oi: row.shortOi, change: row.shortChange }));

  return {
    position: {
      date,
      contract,
      longOi,
      shortOi,
      netShort,
      longChange,
      shortChange,
      netShortChange: shortChange - longChange,
      longShortRatio: shortOi > 0 ? round(longOi / shortOi, 3) : null,
    },
    seats: { contract, long: longSeats, short: shortSeats },
  };
}

/** 当日文件尚未生成时，向前最多找 5 个交易日（会员持仓披露可能滞后） */
async function loadLatestPositions(
  product: FuturesProductKey,
  startDate: string,
  contract: string,
): Promise<{ position: FuturesPositionSnapshot; seats: FuturesSeats } | null> {
  for (let back = 0; back <= 6; back += 1) {
    const candidate = shiftDate(startDate, -back);
    if (isWeekend(candidate)) continue;
    const rows = await loadPositionRows(candidate, product);
    if (!rows) continue;
    const summary = summarizePositions(rows, contract, candidate);
    if (summary) return summary;
  }
  return null;
}

function shiftDate(date: string, offsetDays: number): string {
  const base = new Date(`${date}T00:00:00+08:00`);
  return shanghaiDateFrom(base.getTime() + offsetDays * 86_400_000);
}

function shanghaiDateFrom(timestamp: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/* ------------------------------- 行情报价 ------------------------------- */

interface SinaFutureQuote {
  last: number;
  prevClose: number;
  volume: number;
  openInterest: number;
  quoteDate: string | null;
  quoteTime: string | null;
}

async function fetchSinaQuotes(): Promise<Map<FuturesProductKey, SinaFutureQuote>> {
  const result = new Map<FuturesProductKey, SinaFutureQuote>();
  try {
    const text = await requestText(SINA_QUOTE_URL, {
      encoding: 'gbk',
      referer: 'https://finance.sina.com.cn',
      timeout: 8_000,
      retries: 0,
    });
    for (const match of text.matchAll(/var hq_str_nf_(IF|IH|IC|IM)0="([^"]*)"/g)) {
      const fields = match[2].split(',');
      if (fields.length < 14) continue;
      const dateIndex = fields.findIndex((field) => /^\d{4}-\d{2}-\d{2}$/.test(field));
      result.set(match[1] as FuturesProductKey, {
        last: toNumber(fields[3]),
        // 期货涨跌按「昨结算」而非昨收：与中金所日行情的涨跌1保持同一口径
        prevClose: toNumber(fields[14]),
        volume: toNumber(fields[4]),
        openInterest: toNumber(fields[6]),
        quoteDate: dateIndex >= 0 ? fields[dateIndex] : null,
        quoteTime: dateIndex >= 0 ? fields[dateIndex + 1] ?? null : null,
      });
    }
  } catch {
    // 报价失败时由日行情兜底
  }
  return result;
}

/* ------------------------------- 现货指数 ------------------------------- */

interface SpotCache {
  at: number;
  closes: Map<FuturesProductKey, Map<string, number>>;
  quotes: Map<FuturesProductKey, { price: number; date: string | null }>;
}

let spotCache: SpotCache | null = null;
let spotLoading: Promise<SpotCache> | null = null;

async function fetchSpot(): Promise<SpotCache> {
  if (spotCache && Date.now() - spotCache.at < 10 * 60_000) return spotCache;
  if (spotLoading) return spotLoading;
  spotLoading = (async () => {
    const closes = new Map<FuturesProductKey, Map<string, number>>();
    const quotes = new Map<FuturesProductKey, { price: number; date: string | null }>();
    const symbols = FUTURES_PRODUCT_KEYS.map((key) => FUTURES_PRODUCT_META[key].spotCode);
    const [quoteMap, bars] = await Promise.all([
      getQuotes(symbols).catch(() => new Map()),
      Promise.all(
        FUTURES_PRODUCT_KEYS.map((key) =>
          getKline(FUTURES_PRODUCT_META[key].spotCode, 160).catch(() => []),
        ),
      ),
    ]);
    FUTURES_PRODUCT_KEYS.forEach((key, index) => {
      const meta = FUTURES_PRODUCT_META[key];
      closes.set(key, new Map(bars[index].map((bar) => [bar.date, bar.close])));
      const quote = quoteMap.get(meta.spotCode);
      quotes.set(key, { price: quote?.price ?? 0, date: quote?.time ? quote.time.slice(0, 8) : null });
    });
    const value: SpotCache = { at: Date.now(), closes, quotes };
    spotCache = value;
    return value;
  })().finally(() => {
    spotLoading = null;
  });
  return spotLoading;
}

/* ------------------------------- 落盘 ------------------------------- */

let writeChain: Promise<void> = Promise.resolve();

function isDailyRecord(value: unknown): value is DailyRecord {
  return Boolean(value) && typeof (value as DailyRecord).date === 'string' && typeof (value as DailyRecord).products === 'object';
}

async function readDailyFile(path: string): Promise<DailyRecord[]> {
  const parsed = await readJsonFile<unknown>(path);
  return Array.isArray(parsed) ? parsed.filter(isDailyRecord) : [];
}

async function readDaily(): Promise<DailyRecord[]> {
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

function saveDaily(record: DailyRecord): Promise<void> {
  const task = writeChain
    .then(async () => {
      const rows = await readDaily();
      const next = rows.filter((row) => row.date !== record.date);
      next.push(record);
      next.sort((a, b) => a.date.localeCompare(b.date));
      await writeJsonAtomic(DAILY_FILE, next.slice(-FUTURES_HISTORY_LIMIT));
    })
    .catch(() => {
      // 落盘失败不影响本次读数
    });
  writeChain = task;
  return task;
}

/* ------------------------------- 回填 ------------------------------- */

function mainContract(rows: Map<string, CffexQuote>, product: FuturesProductKey): CffexQuote | null {
  const scoped = [...rows.values()].filter((row) => row.product === product && row.openInterest > 0);
  if (scoped.length === 0) return null;
  return scoped.sort((a, b) => b.openInterest - a.openInterest)[0];
}

function buildDailyProduct(
  quote: CffexQuote | null,
  summary: { position: FuturesPositionSnapshot } | null,
  spotClose: number | null,
): DailyProductRecord {
  const basisPct =
    quote && spotClose && spotClose > 0 ? round((quote.close / spotClose - 1) * 100, 2) : null;
  return {
    contract: quote?.contract ?? null,
    close: quote?.close ?? null,
    openInterest: quote?.openInterest ?? null,
    volume: quote?.volume ?? null,
    longOi: summary?.position.longOi ?? null,
    shortOi: summary?.position.shortOi ?? null,
    netShort: summary?.position.netShort ?? null,
    basisPct,
  };
}

async function runBackfill(): Promise<number> {
  const stored = await readDaily();
  if (stored.length >= FUTURES_BACKFILL_DAYS) return 0;
  const known = new Set(stored.map((row) => row.date));
  let count = stored.length;
  const spot = await fetchSpot();
  let added = 0;

  for (let back = 1; back <= 45 && count < FUTURES_BACKFILL_DAYS; back += 1) {
    const date = shanghaiDate(-back);
    if (isWeekend(date) || known.has(date)) continue;
    const quotes = await fetchCffexQuotes(date);
    if (!quotes) continue;

    const products: Partial<Record<FuturesProductKey, DailyProductRecord>> = {};
    for (const key of FUTURES_PRODUCT_KEYS) {
      const main = mainContract(quotes, key);
      const rows = main ? await loadPositionRows(date, key) : null;
      const summary = main && rows ? summarizePositions(rows, main.contract, date) : null;
      const spotClose = spot.closes.get(key)?.get(date) ?? null;
      products[key] = buildDailyProduct(main, summary, spotClose);
    }

    await saveDaily({ date, generatedAt: new Date().toISOString(), products });
    known.add(date);
    count += 1;
    added += 1;
  }

  return added;
}

/** 回填失败或没有新增样本时的重试间隔 */
const BACKFILL_RETRY_MS = 3 * 60_000;

let backfillRunning = false;
let backfillBlockedUntil = 0;

function ensureBackfill(availableDays: number): void {
  // 完成态必须由落盘样本天数推导：临时文件被系统清理后，内存里的 done 不能继续压制回填
  if (availableDays >= FUTURES_BACKFILL_DAYS) return;
  if (backfillRunning) return;
  if (Date.now() < backfillBlockedUntil) return;

  backfillRunning = true;
  void runBackfill()
    .then((added) => {
      if (added > 0) console.info(`[futures] 会员持仓回填新增 ${added} 个交易日`);
      else backfillBlockedUntil = Date.now() + BACKFILL_RETRY_MS;
    })
    .catch((error) => {
      backfillBlockedUntil = Date.now() + BACKFILL_RETRY_MS;
      console.warn('[futures] 会员持仓回填失败', error);
    })
    .finally(() => {
      backfillRunning = false;
    });
}

/* ------------------------------- 主装配 ------------------------------- */

export async function buildFuturesPayload(): Promise<FuturesPayload> {
  const generatedAt = new Date().toISOString();
  const today = shanghaiDate(0);
  const [latest, sina, spot, stored] = await Promise.all([
    fetchLatestCffexQuotes(),
    fetchSinaQuotes(),
    fetchSpot(),
    readDaily(),
  ]);

  if (!latest && sina.size === 0 && stored.length === 0) {
    throw new ProviderError('股指期货数据暂不可用', 503, 'DATA_UNAVAILABLE');
  }

  const tradeDate = latest?.date ?? sina.values().next().value?.quoteDate ?? stored[stored.length - 1]?.date ?? null;
  const quoteRows = latest?.rows ?? new Map<string, CffexQuote>();

  const products: FuturesProduct[] = [];
  const contracts: FuturesContractRow[] = [];
  const latestRecord: DailyRecord = {
    date: tradeDate ?? today,
    generatedAt,
    products: {},
  };

  for (const key of FUTURES_PRODUCT_KEYS) {
    const meta = FUTURES_PRODUCT_META[key];
    const main = mainContract(quoteRows, key);
    const contract = main?.contract ?? null;

    const liveQuote = sina.get(key);
    const live = Boolean(liveQuote?.quoteDate && liveQuote.quoteDate === today && !isWeekend(today));
    const last = liveQuote?.last || main?.close || null;
    const prevClose = liveQuote?.prevClose || main?.prevSettle || null;
    const changePct =
      last && prevClose && prevClose > 0 ? round((last / prevClose - 1) * 100, 2) : null;

    let position: FuturesPositionSnapshot | null = null;
    let positionForRecord: FuturesPositionSnapshot | null = null;
    let seats: FuturesSeats | null = null;
    if (contract && tradeDate) {
      const summary = await loadLatestPositions(key, tradeDate, contract);
      if (summary) {
        position = summary.position;
        seats = summary.seats;
        // 披露滞后时，旧持仓只用于当日展示，不能写进 tradeDate 的历史记录
        positionForRecord = position.date === tradeDate ? position : null;
        // 前20榜单每天成员会变化，逐会员增减之和不等于榜单合计差；
        // 趋势图按相邻两日合计差绘制，这里保持同一口径。
        const previous = stored
          .filter((record) => record.date < position!.date)
          .sort((a, b) => b.date.localeCompare(a.date))[0]?.products[key]?.netShort;
        if (typeof previous === 'number' && position.netShort !== null) {
          position = { ...position, netShortChange: position.netShort - previous };
        }
      }
    }

    const spotClose = tradeDate ? spot.closes.get(key)?.get(tradeDate) ?? null : null;
    const spotLive = spot.quotes.get(key)?.price ?? 0;
    const basisSpot = spotLive > 0 ? spotLive : spotClose;
    const days = contract && tradeDate ? daysToExpiry(contract, liveQuote?.quoteDate ?? tradeDate) : null;
    const basisPct =
      last && basisSpot && basisSpot > 0 ? round((last / basisSpot - 1) * 100, 2) : null;
    const basis: FuturesBasisSnapshot | null =
      last && basisSpot
        ? {
            spot: round(basisSpot, 2),
            future: round(last, 2),
            basis: round(last - basisSpot, 2),
            basisPct,
            annualizedPct: annualized(basisPct, days),
            daysToExpiry: days,
            asOf: liveQuote?.quoteDate ?? tradeDate,
          }
        : null;

    const trend: FuturesTrendPoint[] = stored
      .slice()
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((record) => {
        const entry = record.products[key];
        return {
          date: record.date,
          contract: entry?.contract ?? null,
          longOi: entry?.longOi ?? null,
          shortOi: entry?.shortOi ?? null,
          netShort: entry?.netShort ?? null,
          openInterest: entry?.openInterest ?? null,
          volume: entry?.volume ?? null,
          basisPct: entry?.basisPct ?? null,
        };
      })
      .slice(-60);

    products.push({
      key,
      name: meta.name,
      spotCode: meta.spotCode,
      spotName: meta.spotName,
      quote: {
        contract: contract ?? `${key}0`,
        last,
        prevClose,
        changePct,
        volume: liveQuote?.volume || main?.volume || null,
        openInterest: liveQuote?.openInterest || main?.openInterest || null,
        oiChange: main?.oiChange ?? null,
        quoteDate: liveQuote?.quoteDate ?? tradeDate,
        quoteTime: liveQuote?.quoteTime ?? null,
        live,
      },
      position,
      basis,
      trend,
      seats,
    });

    latestRecord.products[key] = buildDailyProduct(
      main,
      positionForRecord ? { position: positionForRecord } : null,
      spotClose,
    );

    for (const row of quoteRows.values()) {
      if (row.product !== key) continue;
      const rowDays = daysToExpiry(row.contract, tradeDate ?? today);
      const rowBasisPct = spotClose && spotClose > 0 ? round((row.close / spotClose - 1) * 100, 2) : null;
      contracts.push({
        contract: row.contract,
        product: key,
        productName: meta.name,
        month: `${row.month.slice(0, 2)}/${row.month.slice(2)}`,
        main: row.contract === contract,
        last: row.close,
        changePct: row.prevSettle > 0 ? round((row.close / row.prevSettle - 1) * 100, 2) : null,
        volume: row.volume,
        openInterest: row.openInterest,
        oiChange: row.oiChange,
        basisPct: rowBasisPct,
        annualizedPct: annualized(rowBasisPct, rowDays),
        daysToExpiry: rowDays,
      });
    }
  }

  if (tradeDate) await saveDaily(latestRecord);

  const records = await readDaily();
  const availableDays = records.length;
  ensureBackfill(availableDays);
  const backfilling = availableDays < FUTURES_BACKFILL_DAYS && backfillRunning;

  let note = `行情与会员持仓以 ${tradeDate ?? '最近交易日'} 为准`;
  if (backfilling) note += `；会员持仓回填中（已有 ${availableDays}/${FUTURES_BACKFILL_DAYS} 个交易日）`;
  else if (availableDays < FUTURES_BACKFILL_DAYS) note += `；趋势样本仅 ${availableDays} 个交易日`;

  const source: SourceMeta = {
    provider: '中金所 · 新浪期货 · 腾讯指数',
    mode: 'mixed',
    asOf: generatedAt,
    note,
  };

  return {
    version: FUTURES_MODEL_VERSION,
    generatedAt,
    tradeDate,
    products,
    contracts: contracts.sort((a, b) =>
      a.product === b.product ? Number(b.main) - Number(a.main) || a.contract.localeCompare(b.contract) : a.product.localeCompare(b.product),
    ),
    history: {
      requestedDays: FUTURES_BACKFILL_DAYS,
      availableDays,
      backfilling,
      note: backfilling
        ? '会员持仓历史正在后台回填，约半分钟后刷新即可看到完整趋势'
        : availableDays >= FUTURES_BACKFILL_DAYS
          ? `已覆盖最近 ${availableDays} 个交易日，之后每日收盘后自动累加`
          : `当前仅有 ${availableDays} 个交易日有效样本，缺失日期不补值`,
    },
    caveats: FUTURES_CAVEATS,
    source,
  };
}
