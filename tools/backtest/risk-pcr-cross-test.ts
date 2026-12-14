/**
 * 风险雷达 M0.5d：PCR 跨品种样本外检验。
 *
 * 目的：M0.5b 在 IO（沪深300）上发现 PCR 有增量，但样本只覆盖 2021-2026 且分年不稳。
 * 本脚本用同一口径检验 MO（中证1000）与 HO（上证50），并统一在 2022-12-23 之后的
 * 共同样本上比较 IO/MO/HO，避免「只有一个品种有效」的过拟合。
 *
 * 数据：中金所每日股指期权 CSV（一次请求同时聚合 MO/HO），新浪现货指数日线。
 * 口径：
 * - PCR(V) = put volume / call volume；PCR(OI) 同理；Delta 加权 PCR 用 |Delta|×量。
 * - front = 当日持仓量最大的到期月；all = 全部到期月。
 * - 5 日中位数平滑；252 日分位；目标为对应现货未来 20 日 MDD。
 * - 预注册方向：高 PCR = 套保/看空需求强 = 风险分高。
 *
 * 跨品种标准（预注册）：
 * - 每个品种：组合（波动+PCR(V)-all）相对单波动 ΔAUC≥0.02、Δlift≥0.10、组合≥80 段 lift≥1.10。
 * - 至少 MO 与 HO 两个样本外品种同时通过，才认为 PCR 可进入下一轮；
 *   只有 IO 通过 = 样本内过拟合，不进入。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, neweyWestSE, spearman, stdev } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const CROSS_FILE = join(DATA, 'cffex-pcr-moho.json');
const IO_FILE = join(DATA, 'cffex-pcr-io.json');
const OUT_FILE = join(DATA, 'risk-pcr-cross-m05.json');

const COMMON_START = '2022-12-23';
const WINDOW = 252;
const MIN_HISTORY = 120;
const FETCH_DELAY_MS = 160;

interface Bar {
  date: string;
  close: number;
}

interface Agg {
  pcrV: number | null;
  pcrOI: number | null;
  pcrDeltaV: number | null;
  pcrDeltaOI: number | null;
  contracts: number;
}

interface CrossRow {
  date: string;
  MO: { all: Agg; front: Agg };
  HO: { all: Agg; front: Agg };
}

interface Obs {
  date: string;
  score: number;
  fwd: number;
  event: boolean;
  year: string;
}

interface EvalResult {
  name: string;
  n: number;
  baseRate: number;
  meanFwd: number;
  auc: number;
  rho: number;
  highN: number;
  highRate: number;
  lowN: number;
  lowRate: number;
  lift: number;
  meanDiff: number;
  nwT: number;
  episodes: { threshold: number; episodes: number; episodeEventRate: number; lift: number }[];
  yearly: { year: string; n: number; highN: number; baseRate: number; highRate: number; lift: number }[];
  verdict: string;
}

/* ------------------------------- 工具 ------------------------------- */

function meanAvailable(values: (number | null)[]): number | null {
  const valid = values.filter((value): value is number => value !== null);
  return valid.length > 0 ? mean(valid) : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentileRank(history: number[], value: number): number {
  if (history.length === 0) return 50;
  let below = 0;
  let equal = 0;
  for (const v of history) {
    if (v < value) below += 1;
    else if (v === value) equal += 1;
  }
  return ((below + equal * 0.5) / history.length) * 100;
}

function pitScore(series: (number | null)[], t: number, higherIsRisky: boolean): number | null {
  const current = series[t];
  if (current === null) return null;
  const history: number[] = [];
  for (let i = Math.max(0, t - WINDOW); i < t; i += 1) {
    const value = series[i];
    if (value !== null) history.push(value);
  }
  if (history.length < MIN_HISTORY) return null;
  const pct = percentileRank(history, current);
  return higherIsRisky ? pct : 100 - pct;
}

function auc(scores: number[], labels: boolean[]): number {
  const positive = labels.filter(Boolean).length;
  const negative = labels.length - positive;
  if (positive === 0 || negative === 0) return 0.5;
  const pairs = scores.map((score, i) => ({ score, positive: labels[i] })).sort((a, b) => a.score - b.score);
  const ranks = new Array<number>(pairs.length);
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].score === pairs[i].score) j += 1;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[k] = rank;
    i = j + 1;
  }
  let rankSum = 0;
  pairs.forEach((pair, index) => {
    if (pair.positive) rankSum += ranks[index];
  });
  return (rankSum - (positive * (positive + 1)) / 2) / (positive * negative);
}

function forwardMDD(closes: number[], t: number, horizon: number): number | null {
  if (t + horizon >= closes.length) return null;
  let min = closes[t + 1];
  for (let i = t + 2; i <= t + horizon; i += 1) min = Math.min(min, closes[i]);
  return min / closes[t] - 1;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------- MO/HO 抓取 ------------------------------- */

function parseCrossCsv(text: string, date: string): CrossRow | null {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return null;

  const yymm = date.slice(2, 4) + date.slice(5, 7);
  const products: Record<'MO' | 'HO', { all: InProgress; byMonth: Map<string, InProgress> }> = {
    MO: { all: emptyAcc(), byMonth: new Map() },
    HO: { all: emptyAcc(), byMonth: new Map() },
  };

  for (const line of lines.slice(1)) {
    const fields = line.split(',');
    const code = (fields[0] ?? '').trim();
    const match = code.match(/^([A-Z]{2})(\d{4})-([CP])-(\d+(?:\.\d+)?)$/);
    if (!match) continue;
    const product = match[1] as 'MO' | 'HO';
    if (product !== 'MO' && product !== 'HO') continue;
    const month = match[2];
    if (month < yymm) continue;
    const type = match[3];
    const volume = Number(fields[4]) || 0;
    const oi = Number(fields[6]) || 0;
    const delta = Math.abs(Number(fields[13])) || 0;
    const state = products[product];
    const monthAcc = state.byMonth.get(month) ?? emptyAcc();
    for (const acc of [state.all, monthAcc]) {
      acc.n += 1;
      if (type === 'C') {
        acc.cv += volume;
        acc.coi += oi;
        acc.cdv += delta * volume;
        acc.cdoi += delta * oi;
      } else {
        acc.pv += volume;
        acc.poi += oi;
        acc.pdv += delta * volume;
        acc.pdoi += delta * oi;
      }
    }
    state.byMonth.set(month, monthAcc);
  }

  const build = (state: { all: InProgress; byMonth: Map<string, InProgress> }) => {
    if (state.all.n === 0) return null;
    const ratio = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : null);
    const all: Agg = {
      pcrV: ratio(state.all.pv, state.all.cv),
      pcrOI: ratio(state.all.poi, state.all.coi),
      pcrDeltaV: ratio(state.all.pdv, state.all.cdv),
      pcrDeltaOI: ratio(state.all.pdoi, state.all.cdoi),
      contracts: state.all.n,
    };
    let frontMonth = '';
    let front: InProgress | null = null;
    for (const [month, acc] of state.byMonth) {
      if (!front || acc.coi + acc.poi > front.coi + front.poi) {
        frontMonth = month;
        front = acc;
      }
    }
    const frontAgg: Agg = front
      ? {
          pcrV: ratio(front.pv, front.cv),
          pcrOI: ratio(front.poi, front.coi),
          pcrDeltaV: ratio(front.pdv, front.cdv),
          pcrDeltaOI: ratio(front.pdoi, front.cdoi),
          contracts: front.n,
        }
      : { pcrV: null, pcrOI: null, pcrDeltaV: null, pcrDeltaOI: null, contracts: 0 };
    return { all, front: frontAgg, frontMonth };
  };

  const mo = build(products.MO);
  const ho = build(products.HO);
  if (!mo && !ho) return null;
  return {
    date,
    MO: mo ? { all: mo.all, front: mo.front } : { all: emptyAgg(), front: emptyAgg() },
    HO: ho ? { all: ho.all, front: ho.front } : { all: emptyAgg(), front: emptyAgg() },
  };
}

interface InProgress {
  cv: number;
  pv: number;
  coi: number;
  poi: number;
  cdv: number;
  pdv: number;
  cdoi: number;
  pdoi: number;
  n: number;
}

function emptyAcc(): InProgress {
  return { cv: 0, pv: 0, coi: 0, poi: 0, cdv: 0, pdv: 0, cdoi: 0, pdoi: 0, n: 0 };
}

function emptyAgg(): Agg {
  return { pcrV: null, pcrOI: null, pcrDeltaV: null, pcrDeltaOI: null, contracts: 0 };
}

async function fetchCross(date: string): Promise<CrossRow> {
  const [year, month, day] = date.split('-');
  const url = `http://www.cffex.com.cn/sj/hqsj/rtj/${year}${month}/${day}/${year}${month}${day}_1.csv`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(30000),
      });
      if (response.status === 403 || response.status === 429) throw new Error(`限流 ${response.status}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const parsed = parseCrossCsv(new TextDecoder('gbk').decode(buffer), date);
      if (!parsed) throw new Error('无 MO/HO 合约');
      return parsed;
    } catch (error) {
      lastError = error;
      await sleep(600 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function loadOrFetchCross(dates: string[]): Promise<Map<string, CrossRow>> {
  const cache = new Map<string, CrossRow>();
  if (existsSync(CROSS_FILE)) {
    try {
      const rows = JSON.parse(readFileSync(CROSS_FILE, 'utf8')) as CrossRow[];
      for (const row of rows) cache.set(row.date, row);
      console.log(`MO/HO 缓存：${cache.size} 天`);
    } catch {
      // 重建
    }
  }

  const missing = dates.filter((date) => !cache.has(date));
  console.log(`MO/HO 待抓取：${missing.length} 天（共 ${dates.length} 天）`);
  let fetched = 0;
  let failures = 0;
  for (const date of missing) {
    try {
      cache.set(date, await fetchCross(date));
      fetched += 1;
      failures = 0;
      if (fetched % 25 === 0) {
        writeFileSync(CROSS_FILE, JSON.stringify([...cache.values()].sort((a, b) => a.date.localeCompare(b.date))));
        console.log(`  已抓取 ${fetched}/${missing.length}，最新 ${date}`);
      }
      await sleep(FETCH_DELAY_MS);
    } catch (error) {
      failures += 1;
      console.warn(`  失败 ${date}: ${error instanceof Error ? error.message : String(error)}`);
      if (failures >= 8) throw new Error('连续失败，停止以避免被封禁');
    }
  }
  writeFileSync(CROSS_FILE, JSON.stringify([...cache.values()].sort((a, b) => a.date.localeCompare(b.date))));
  console.log(`MO/HO 缓存写入：${cache.size} 天`);
  return cache;
}

/* ------------------------------- 评估 ------------------------------- */

function buildObs(dates: string[], closes: number[], series: (number | null)[], horizon: number, eventThreshold: number): Obs[] {
  const out: Obs[] = [];
  for (let i = 0; i < dates.length; i += 1) {
    const score = series[i];
    if (score === null) continue;
    const fwd = forwardMDD(closes, i, horizon);
    if (fwd === null) continue;
    out.push({ date: dates[i], score, fwd, event: fwd <= eventThreshold, year: dates[i].slice(0, 4) });
  }
  return out;
}

function evaluate(name: string, obs: Obs[]): EvalResult {
  const n = obs.length;
  const baseRate = n > 0 ? obs.filter((o) => o.event).length / n : 0;
  const scores = obs.map((o) => o.score);
  const forwards = obs.map((o) => o.fwd);
  const aucValue = auc(scores, obs.map((o) => o.event));
  const rho = n >= 3 ? spearman(scores, forwards) : 0;

  const high = obs.filter((o) => o.score >= 80);
  const low = obs.filter((o) => o.score <= 20);
  const hasBoth = high.length > 0 && low.length > 0;
  const highRate = high.length > 0 ? high.filter((o) => o.event).length / high.length : 0;
  const lowRate = low.length > 0 ? low.filter((o) => o.event).length / low.length : 0;
  const meanDiff = hasBoth ? mean(high.map((o) => o.fwd)) - mean(low.map((o) => o.fwd)) : 0;
  const seHigh = high.length > 1 ? neweyWestSE(high.map((o) => o.fwd), 20) : 0;
  const seLow = low.length > 1 ? neweyWestSE(low.map((o) => o.fwd), 20) : 0;
  const nwT = hasBoth && (seHigh > 0 || seLow > 0) ? meanDiff / Math.hypot(seHigh, seLow) : 0;
  const lift = baseRate > 0 ? highRate / baseRate : 0;

  const episodes = [75, 80, 85].map((threshold) => {
    let inEpisode = false;
    const starts: Obs[] = [];
    for (const o of obs) {
      if (o.score >= threshold) {
        if (!inEpisode) starts.push(o);
        inEpisode = true;
      } else {
        inEpisode = false;
      }
    }
    const hits = starts.filter((o) => o.event).length;
    const episodeEventRate = starts.length > 0 ? hits / starts.length : 0;
    return { threshold, episodes: starts.length, episodeEventRate, lift: baseRate > 0 ? episodeEventRate / baseRate : 0 };
  });

  const years = [...new Set(obs.map((o) => o.year))].sort();
  const yearly = years.map((year) => {
    const sub = obs.filter((o) => o.year === year);
    const highSub = sub.filter((o) => o.score >= 80);
    const yearBase = sub.length > 0 ? sub.filter((o) => o.event).length / sub.length : 0;
    const yearHigh = highSub.length > 0 ? highSub.filter((o) => o.event).length / highSub.length : 0;
    return { year, n: sub.length, highN: highSub.length, baseRate: yearBase, highRate: yearHigh, lift: yearBase > 0 ? yearHigh / yearBase : 0 };
  });

  const episodeAt80 = episodes.find((episode) => episode.threshold === 80);
  let verdict = '无区分度';
  if (n < 200) verdict = '样本不足';
  else if (high.length < 20 || low.length < 20) verdict = '分组样本不足';
  else if (aucValue >= 0.55 && lift >= 1.2 && nwT <= -2 && (episodeAt80?.lift ?? 0) >= 1.2) verdict = '可用（领先成立）';
  else if (aucValue >= 0.55 && lift >= 1.2 && (episodeAt80?.lift ?? 0) < 1.2) verdict = '日度有区分，预警段无优势（同步）';
  else if (aucValue >= 0.55 && lift >= 1.2) verdict = '有区分度，显著性不足';
  else if (aucValue <= 0.45) verdict = '方向相反，需翻转后重新预注册';

  return {
    name,
    n,
    baseRate,
    meanFwd: n > 0 ? mean(forwards) : 0,
    auc: aucValue,
    rho,
    highN: high.length,
    highRate,
    lowN: low.length,
    lowRate,
    lift,
    meanDiff,
    nwT,
    episodes,
    yearly,
    verdict,
  };
}

/* ------------------------------- 主流程 ------------------------------- */

const pct1 = (value: number) => `${(value * 100).toFixed(1)}%`;

interface ProductSpec {
  name: 'IO' | 'MO' | 'HO';
  spot: string;
  cache: 'io' | 'cross';
}

const PRODUCTS: ProductSpec[] = [
  { name: 'IO', spot: 'sh000300', cache: 'io' },
  { name: 'MO', spot: 'sh000852', cache: 'cross' },
  { name: 'HO', spot: 'sh000016', cache: 'cross' },
];

function loadSpot(symbol: string): Bar[] {
  const file = join(DATA, `lead-spot-${symbol}.json`);
  if (!existsSync(file)) throw new Error(`缺少现货缓存：${file}`);
  return (JSON.parse(readFileSync(file, 'utf8')) as Bar[]).filter(
    (bar) => /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && bar.close > 0,
  );
}

function pcrFor(
  cache: 'io' | 'cross',
  ioMap: Map<string, any>,
  crossMap: Map<string, CrossRow>,
  product: 'IO' | 'MO' | 'HO',
  date: string,
): Agg | null {
  if (cache === 'io') {
    const row = ioMap.get(date);
    if (!row) return null;
    return {
      pcrV: row.all?.pcrV ?? null,
      pcrOI: row.all?.pcrOI ?? null,
      pcrDeltaV: null,
      pcrDeltaOI: null,
      contracts: row.all?.contracts ?? 0,
    };
  }
  const row = crossMap.get(date);
  if (!row) return null;
  return product === 'MO' ? row.MO.all : row.HO.all;
}

function median5(series: (number | null)[]): (number | null)[] {
  return series.map((value, i) => {
    if (i < 4) return null;
    const window = series.slice(i - 4, i + 1).filter((v): v is number => v !== null);
    return window.length >= 3 ? median(window) : null;
  });
}

async function main() {
  console.log('风险雷达 M0.5d · PCR 跨品种样本外检验');
  const moSpot = loadSpot('sh000852');
  const fetchDates = moSpot.map((bar) => bar.date).filter((date) => date >= COMMON_START);
  const crossMap = await loadOrFetchCross(fetchDates);

  const ioRows = JSON.parse(readFileSync(IO_FILE, 'utf8')) as any[];
  const ioMap = new Map<string, any>(ioRows.map((row) => [row.date, row]));

  const results: Record<string, Record<string, EvalResult>> = {};
  const summaries: any[] = [];

  for (const spec of PRODUCTS) {
    const spot = loadSpot(spec.spot).filter((bar) => bar.date >= COMMON_START);
    const dates = spot.map((bar) => bar.date);
    const closes = spot.map((bar) => bar.close);
    const pcrV: (number | null)[] = [];
    const pcrOI: (number | null)[] = [];
    const pcrDeltaV: (number | null)[] = [];
    for (const date of dates) {
      const agg = pcrFor(spec.cache, ioMap, crossMap, spec.name, date);
      pcrV.push(agg?.pcrV ?? null);
      pcrOI.push(agg?.pcrOI ?? null);
      pcrDeltaV.push(agg?.pcrDeltaV ?? null);
    }
    const pcrV5 = median5(pcrV);
    const pcrOI5 = median5(pcrOI);
    const pcrDeltaV5 = median5(pcrDeltaV);

    const returns = new Array<number | null>(dates.length).fill(null);
    for (let i = 1; i < dates.length; i += 1) returns[i] = Math.log(closes[i] / closes[i - 1]);
    const vol20 = dates.map((_, i) => {
      if (i < 19) return null;
      const slice = returns.slice(i - 19, i + 1);
      return slice.every((value): value is number => value !== null) ? stdev(slice) * Math.sqrt(252) : null;
    });

    const volScore = dates.map((_, i) => pitScore(vol20, i, true));
    const pcrScore = dates.map((_, i) => pitScore(pcrV5, i, true));
    const pcrOIScore = dates.map((_, i) => pitScore(pcrOI5, i, true));
    const pcrDeltaScore = dates.map((_, i) => pitScore(pcrDeltaV5, i, true));
    const combo = dates.map((_, i) => meanAvailable([volScore[i], pcrScore[i]]));

    const reports = {
      波动: evaluate('波动', buildObs(dates, closes, volScore, 20, -0.08)),
      'PCR(V)': evaluate('PCR(V)', buildObs(dates, closes, pcrScore, 20, -0.08)),
      'PCR(OI)': evaluate('PCR(OI)', buildObs(dates, closes, pcrOIScore, 20, -0.08)),
      'PCR(Delta)': evaluate('PCR(Delta)', buildObs(dates, closes, pcrDeltaScore, 20, -0.08)),
      '波动+PCR': evaluate('波动+PCR', buildObs(dates, closes, combo, 20, -0.08)),
    };
    results[spec.name] = reports;

    const vol = reports['波动'];
    const best = reports['PCR(V)'];
    const comboResult = reports['波动+PCR'];
    const episode = comboResult.episodes.find((item) => item.threshold === 80);
    const deltaAuc = comboResult.auc - vol.auc;
    const deltaLift = comboResult.lift - vol.lift;
    const episodeLift = episode?.lift ?? 0;
    const passed = deltaAuc >= 0.02 && deltaLift >= 0.1 && episodeLift >= 1.1;
    summaries.push({
      product: spec.name,
      n: vol.n,
      volAuc: vol.auc,
      pcrAuc: best.auc,
      comboAuc: comboResult.auc,
      deltaAuc,
      pcrLift: best.lift,
      comboLift: comboResult.lift,
      episodeLift,
      passed,
    });
  }

  console.log('\n=== 共同样本 · 2022-12-23 起 · 目标 -8% ===');
  console.log('品种   n     波动AUC  PCR AUC  组合AUC  ΔAUC   PCR lift  组合 lift  段lift  结论');
  for (const s of summaries) {
    console.log(
      `${String(s.product).padEnd(5)}${String(s.n).padStart(5)} ${s.volAuc.toFixed(3).padStart(7)} ${s.pcrAuc.toFixed(3).padStart(7)} ${s.comboAuc.toFixed(3).padStart(7)} ${s.deltaAuc.toFixed(3).padStart(6)} ${s.pcrLift.toFixed(2).padStart(8)} ${s.comboLift.toFixed(2).padStart(8)} ${s.episodeLift.toFixed(2).padStart(6)}  ${s.passed ? '通过' : '不通过'}`,
    );
  }

  const oosPass = summaries.filter((s) => (s.product === 'MO' || s.product === 'HO') && s.passed).length;
  console.log(
    oosPass >= 2
      ? '结论：MO 与 HO 两个样本外品种同时通过，PCR 可进入下一轮（仍需更长历史复核）'
      : `结论：样本外仅 ${oosPass}/2 通过，PCR 不稳定，不进入风险雷达`,
  );

  for (const spec of PRODUCTS) {
    console.log(`\n${spec.name} · 组合分年（≥80 组）:`);
    console.log('  年份   样本  高分日  高分事件率  基础率  lift');
    for (const year of results[spec.name]['波动+PCR'].yearly) {
      console.log(
        `  ${year.year}  ${String(year.n).padStart(4)} ${String(year.highN).padStart(5)} ${pct1(year.highRate).padStart(9)} ${pct1(year.baseRate).padStart(7)} ${year.lift.toFixed(2)}`,
      );
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    sample: { start: COMMON_START, note: 'IO/MO/HO 共同样本；IO 此前 2021-2026 的样本内结果另见 risk-pcr-m05.json' },
    standard: 'ΔAUC≥0.02、Δlift≥0.10、组合≥80段lift≥1.10；MO 与 HO 至少两个样本外品种通过',
    summaries,
    results,
    caveats: [
      '共同样本从 2022-12-23 起，MO/HO 期权历史较短；仍未覆盖 2015/2018/2020 疫情冲击。',
      'MO/HO 的成交与持仓远小于 IO，PCR 噪声更大；已用 5 日中位数和 252 日分位。',
      'Delta 加权 PCR 仅 MO/HO 有数据，IO 缓存未存 Delta；跨品种比较以 PCR(V)-all 为准。',
      '样本外通过只代表「值得继续验证」，不代表可以直接上线为预警信号。',
    ],
  };
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
