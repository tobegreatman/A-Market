/**
 * 风险雷达 M0.5b：期权 Put/Call Ratio（PCR）的增量检验。
 *
 * 数据：中金所每日股指期权行情 CSV（IO 沪深300股指期权，2019-12 起）。
 * 字段：合约代码、成交量、成交金额、持仓量、Delta 等；本脚本聚合看跌/看涨的
 *       成交量、持仓量、成交金额，得到 PCR。
 *
 * 口径：
 * - PCR(V) = put volume / call volume
 * - PCR(OI) = put open interest / call open interest
 * - PCR(AMT) = put turnover / call turnover
 * - front = 当日持仓量最大的到期月；all = 全部到期月
 * - 5 日中位数平滑，避免到期日跳变
 * - 分位基准为过去 252 个观测（不含当日）
 * - 目标：沪深300 未来 20 日最大回撤（t+1 ~ t+20），重叠样本 NW(lag=20)
 *
 * 预注册方向：
 * - 高 PCR（看跌成交/持仓占比高）= 套保/看空需求强 = 风险分高。
 * - 若 AUC < 0.45，说明方向相反，只能作为「反向/出清」假设，不能直接采用。
 *
 * 增量标准：
 * - 组合（波动+PCR）相对单波动：ΔAUC ≥0.02、Δlift ≥0.10、组合 ≥80 段 lift ≥1.10。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, neweyWestSE, spearman, stdev } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const SPOT_FILE = join(DATA, 'lead-spot-sh000300.json');
const PCR_FILE = join(DATA, 'cffex-pcr-io.json');
const OUT_FILE = join(DATA, 'risk-pcr-m05.json');

const PRODUCT = 'IO';
const START_DATE = '2019-12-23';
const WINDOW = 252;
const MIN_HISTORY = 120;
const FETCH_DELAY_MS = 180;

interface Bar {
  date: string;
  close: number;
}

interface PcrRow {
  date: string;
  /** 全部到期月 */
  all: { pcrV: number | null; pcrOI: number | null; pcrAmt: number | null; contracts: number };
  /** 持仓量最大的到期月 */
  front: { month: string; pcrV: number | null; pcrOI: number | null; pcrAmt: number | null; contracts: number };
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
  thresholds: { threshold: number; signalN: number; precision: number; recall: number; falseAlarm: number; lift: number }[];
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

/* ------------------------------- PCR 抓取 ------------------------------- */

function parsePcrCsv(text: string, date: string): PcrRow | null {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return null;

  interface Acc {
    cv: number;
    pv: number;
    coi: number;
    poi: number;
    ca: number;
    pa: number;
    n: number;
  }
  const all: Acc = { cv: 0, pv: 0, coi: 0, poi: 0, ca: 0, pa: 0, n: 0 };
  const byMonth = new Map<string, Acc>();
  const yymm = date.slice(2, 4) + date.slice(5, 7);

  for (const line of lines.slice(1)) {
    const fields = line.split(',');
    const code = (fields[0] ?? '').trim();
    const match = code.match(/^([A-Z]{2})(\d{4})-([CP])-(\d+(?:\.\d+)?)$/);
    if (!match || match[1] !== PRODUCT) continue;
    const month = match[2];
    if (month < yymm) continue;
    const type = match[3];
    const volume = Number(fields[4]) || 0;
    const amount = Number(fields[5]) || 0;
    const oi = Number(fields[6]) || 0;

    const target = byMonth.get(month) ?? { cv: 0, pv: 0, coi: 0, poi: 0, ca: 0, pa: 0, n: 0 };
    for (const acc of [all, target]) {
      acc.n += 1;
      if (type === 'C') {
        acc.cv += volume;
        acc.coi += oi;
        acc.ca += amount;
      } else {
        acc.pv += volume;
        acc.poi += oi;
        acc.pa += amount;
      }
    }
    byMonth.set(month, target);
  }

  if (all.n === 0) return null;
  const ratio = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : null);
  let frontMonth = '';
  let frontAcc: Acc | null = null;
  for (const [month, acc] of byMonth) {
    if (!frontAcc || acc.coi + acc.poi > frontAcc.coi + frontAcc.poi) {
      frontMonth = month;
      frontAcc = acc;
    }
  }

  return {
    date,
    all: {
      pcrV: ratio(all.pv, all.cv),
      pcrOI: ratio(all.poi, all.coi),
      pcrAmt: ratio(all.pa, all.ca),
      contracts: all.n,
    },
    front: frontAcc
      ? {
          month: frontMonth,
          pcrV: ratio(frontAcc.pv, frontAcc.cv),
          pcrOI: ratio(frontAcc.poi, frontAcc.coi),
          pcrAmt: ratio(frontAcc.pa, frontAcc.ca),
          contracts: frontAcc.n,
        }
      : { month: '', pcrV: null, pcrOI: null, pcrAmt: null, contracts: 0 },
  };
}

async function fetchPcr(date: string): Promise<PcrRow> {
  const [year, month, day] = date.split('-');
  const url = `http://www.cffex.com.cn/sj/hqsj/rtj/${year}${month}/${day}/${year}${month}${day}_1.csv`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
      if (response.status === 403 || response.status === 429) {
        throw new Error(`CFFEX 限流 ${response.status}`);
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const text = new TextDecoder('gbk').decode(buffer);
      const parsed = parsePcrCsv(text, date);
      if (!parsed) throw new Error('无 IO 合约');
      return parsed;
    } catch (error) {
      lastError = error;
      await sleep(600 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function loadOrFetchPcr(dates: string[]): Promise<PcrRow[]> {
  const cache = new Map<string, PcrRow>();
  if (existsSync(PCR_FILE)) {
    try {
      const rows = JSON.parse(readFileSync(PCR_FILE, 'utf8')) as PcrRow[];
      for (const row of rows) cache.set(row.date, row);
      console.log(`PCR 缓存：${cache.size} 天`);
    } catch {
      // 缓存损坏时重建
    }
  }

  const missing = dates.filter((date) => !cache.has(date));
  console.log(`PCR 待抓取：${missing.length} 天（共 ${dates.length} 天）`);
  let fetched = 0;
  let failures = 0;
  for (const date of missing) {
    try {
      const row = await fetchPcr(date);
      cache.set(date, row);
      fetched += 1;
      failures = 0;
      if (fetched % 25 === 0) {
        const rows = [...cache.values()].sort((a, b) => a.date.localeCompare(b.date));
        writeFileSync(PCR_FILE, JSON.stringify(rows));
        console.log(`  已抓取 ${fetched}/${missing.length}，最新 ${date}`);
      }
      await sleep(FETCH_DELAY_MS);
    } catch (error) {
      failures += 1;
      console.warn(`  抓取失败 ${date}: ${error instanceof Error ? error.message : String(error)}`);
      if (failures >= 8) throw new Error('连续抓取失败，停止以避免被封禁');
    }
  }

  const rows = [...cache.values()].sort((a, b) => a.date.localeCompare(b.date));
  writeFileSync(PCR_FILE, JSON.stringify(rows));
  console.log(`PCR 缓存写入：${rows.length} 天`);
  return rows;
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

  const thresholds = [60, 70, 75, 80, 85, 90].map((threshold) => {
    const signal = obs.filter((o) => o.score >= threshold);
    const hits = signal.filter((o) => o.event).length;
    const precision = signal.length > 0 ? hits / signal.length : 0;
    return {
      threshold,
      signalN: signal.length,
      precision,
      recall: n > 0 ? hits / obs.filter((o) => o.event).length : 0,
      falseAlarm: 1 - precision,
      lift: baseRate > 0 ? precision / baseRate : 0,
    };
  });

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
    return {
      threshold,
      episodes: starts.length,
      episodeEventRate,
      lift: baseRate > 0 ? episodeEventRate / baseRate : 0,
    };
  });

  const years = [...new Set(obs.map((o) => o.year))].sort();
  const yearly = years.map((year) => {
    const sub = obs.filter((o) => o.year === year);
    const highSub = sub.filter((o) => o.score >= 80);
    const yearBase = sub.length > 0 ? sub.filter((o) => o.event).length / sub.length : 0;
    const yearHigh = highSub.length > 0 ? highSub.filter((o) => o.event).length / highSub.length : 0;
    return {
      year,
      n: sub.length,
      highN: highSub.length,
      baseRate: yearBase,
      highRate: yearHigh,
      lift: yearBase > 0 ? yearHigh / yearBase : 0,
    };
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
    thresholds,
    yearly,
    verdict,
  };
}

/* ------------------------------- 主流程 ------------------------------- */

const pct1 = (value: number) => `${(value * 100).toFixed(1)}%`;

async function main() {
  console.log('风险雷达 M0.5b · 期权 PCR 增量检验');
  if (!existsSync(SPOT_FILE)) throw new Error(`缺少现货缓存：${SPOT_FILE}`);
  const spot = JSON.parse(readFileSync(SPOT_FILE, 'utf8')) as Bar[];
  const spotDates = spot.map((bar) => bar.date).filter((date) => date >= START_DATE);
  const spotClose = spot.filter((bar) => bar.date >= START_DATE).map((bar) => bar.close);
  console.log(`沪深300：${spotDates[0]} ~ ${spotDates.at(-1)}，${spotDates.length} 天`);

  const pcrRows = await loadOrFetchPcr(spotDates);
  const pcrMap = new Map(pcrRows.map((row) => [row.date, row]));

  const dates: string[] = [];
  const closes: number[] = [];
  const pcrVAllRaw: (number | null)[] = [];
  const pcrOIAllRaw: (number | null)[] = [];
  const pcrVFrontRaw: (number | null)[] = [];
  const pcrOIFrontRaw: (number | null)[] = [];
  for (let i = 0; i < spotDates.length; i += 1) {
    const row = pcrMap.get(spotDates[i]);
    dates.push(spotDates[i]);
    closes.push(spotClose[i]);
    pcrVAllRaw.push(row?.all.pcrV ?? null);
    pcrOIAllRaw.push(row?.all.pcrOI ?? null);
    pcrVFrontRaw.push(row?.front.pcrV ?? null);
    pcrOIFrontRaw.push(row?.front.pcrOI ?? null);
  }

  const median5 = (series: (number | null)[]): (number | null)[] =>
    series.map((value, i) => {
      if (i < 4) return null;
      const window = series.slice(i - 4, i + 1).filter((v): v is number => v !== null);
      return window.length >= 3 ? median(window) : null;
    });

  const pcrVAll = median5(pcrVAllRaw);
  const pcrOIAll = median5(pcrOIAllRaw);
  const pcrVFront = median5(pcrVFrontRaw);
  const pcrOIFront = median5(pcrOIFrontRaw);

  const returns = new Array<number | null>(dates.length).fill(null);
  for (let i = 1; i < dates.length; i += 1) returns[i] = Math.log(closes[i] / closes[i - 1]);
  const vol20 = dates.map((_, i) => {
    if (i < 19) return null;
    const slice = returns.slice(i - 19, i + 1);
    return slice.every((value): value is number => value !== null) ? stdev(slice) * Math.sqrt(252) : null;
  });

  const volScore = dates.map((_, i) => pitScore(vol20, i, true));
  const scores = {
    'PCR(V)-all': dates.map((_, i) => pitScore(pcrVAll, i, true)),
    'PCR(OI)-all': dates.map((_, i) => pitScore(pcrOIAll, i, true)),
    'PCR(V)-front': dates.map((_, i) => pitScore(pcrVFront, i, true)),
    'PCR(OI)-front': dates.map((_, i) => pitScore(pcrOIFront, i, true)),
  };
  const combo = dates.map((_, i) =>
    meanAvailable([volScore[i], scores['PCR(OI)-front'][i], scores['PCR(V)-front'][i]]),
  );

  const eventReports: Record<string, Record<string, EvalResult>> = {};
  for (const [label, threshold] of [
    ['-5%', -0.05],
    ['-8%', -0.08],
    ['-10%', -0.10],
  ] as const) {
    const reports: Record<string, EvalResult> = {
      波动: evaluate('波动', buildObs(dates, closes, volScore, 20, threshold)),
      'PCR(V)-all': evaluate('PCR(V)-all', buildObs(dates, closes, scores['PCR(V)-all'], 20, threshold)),
      'PCR(OI)-all': evaluate('PCR(OI)-all', buildObs(dates, closes, scores['PCR(OI)-all'], 20, threshold)),
      'PCR(V)-front': evaluate('PCR(V)-front', buildObs(dates, closes, scores['PCR(V)-front'], 20, threshold)),
      'PCR(OI)-front': evaluate('PCR(OI)-front', buildObs(dates, closes, scores['PCR(OI)-front'], 20, threshold)),
      '波动+PCR': evaluate('波动+PCR', buildObs(dates, closes, combo, 20, threshold)),
    };
    eventReports[label] = reports;
  }

  for (const label of ['-8%', '-10%']) {
    console.log(`\n=== ${label} 分信号（沪深300，未来20日MDD） ===`);
    console.log('信号            n    AUC   ≥80事件率  lift   NW-t  段后事件率 段lift  判定');
    for (const result of Object.values(eventReports[label])) {
      const episode = result.episodes.find((item) => item.threshold === 80);
      console.log(
        `${result.name.padEnd(14)}${String(result.n).padStart(5)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highRate).padStart(9)} ${result.lift.toFixed(2).padStart(6)} ${result.nwT.toFixed(2).padStart(6)} ${pct1(episode?.episodeEventRate ?? 0).padStart(9)} ${(episode?.lift ?? 0).toFixed(2).padStart(6)}  ${result.verdict}`,
      );
    }
  }

  const severe = eventReports['-8%'];
  const vol = severe['波动'];
  const bestPcr = Object.entries(severe)
    .filter(([name]) => name.startsWith('PCR'))
    .sort((a, b) => b[1].auc - a[1].auc)[0];
  const comboResult = severe['波动+PCR'];
  const deltaAuc = comboResult.auc - vol.auc;
  const deltaLift = comboResult.lift - vol.lift;
  const comboEpisode = comboResult.episodes.find((item) => item.threshold === 80);
  const comboEpisodeLift = comboEpisode?.lift ?? 0;

  // 状态条件：PCR 是否只是在代理「当前高波动」
  const volByDate = new Map(dates.map((date, i) => [date, volScore[i]]));
  const inHighVol = (obs: Obs) => {
    const value = volByDate.get(obs.date);
    return value !== null && value !== undefined && value >= 50;
  };
  const highVolPcr = evaluate(
    '高波动内 PCR(V)',
    buildObs(dates, closes, scores['PCR(V)-all'], 20, -0.08).filter(inHighVol),
  );
  const highVolVol = evaluate(
    '高波动内 波动',
    buildObs(dates, closes, volScore, 20, -0.08).filter(inHighVol),
  );
  console.log('\n=== 状态条件（-8%）===');
  console.log('信号            n    AUC   ≥80事件率  lift  判定');
  for (const result of [highVolVol, highVolPcr]) {
    console.log(
      `${result.name.padEnd(14)}${String(result.n).padStart(5)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highRate).padStart(9)} ${result.lift.toFixed(2).padStart(6)}  ${result.verdict}`,
    );
  }

  console.log('\n=== 增量检验（-8%） ===');
  console.log(`单波动 AUC=${vol.auc.toFixed(3)} · lift=${vol.lift.toFixed(2)}`);
  console.log(`最佳 PCR ${bestPcr?.[0] ?? '—'} AUC=${bestPcr ? bestPcr[1].auc.toFixed(3) : '—'} · lift=${bestPcr ? bestPcr[1].lift.toFixed(2) : '—'}`);
  console.log(`波动+PCR AUC=${comboResult.auc.toFixed(3)} · lift=${comboResult.lift.toFixed(2)} · ΔAUC=${deltaAuc.toFixed(3)} · Δlift=${deltaLift.toFixed(2)} · 段lift=${comboEpisodeLift.toFixed(2)}`);
  console.log(
    deltaAuc >= 0.02 && deltaLift >= 0.1 && comboEpisodeLift >= 1.1
      ? '结论：PCR 有增量，可进入下一轮（仍需扩样本复核）'
      : '结论：PCR 无增量，不进入风险雷达',
  );

  const report = {
    generatedAt: new Date().toISOString(),
    data: {
      source: '中金所每日股指期权行情 CSV（IO，2019-12-23 起）',
      spot: '新浪 sh000300 日线',
      note: 'PCR=看跌/看涨成交量或持仓量；front=当日持仓量最大的到期月；5日中位数平滑；分位基准252日；目标为未来20日MDD。',
    },
    sample: { start: dates[0], end: dates.at(-1), days: dates.length },
    events: eventReports,
    regime: {
      highVol: { vol: highVolVol, pcr: highVolPcr },
    },
    incremental: {
      volAuc: vol.auc,
      volLift: vol.lift,
      bestPcr: bestPcr ? { name: bestPcr[0], auc: bestPcr[1].auc, lift: bestPcr[1].lift } : null,
      comboAuc: comboResult.auc,
      comboLift: comboResult.lift,
      deltaAuc,
      deltaLift,
      comboEpisodeLift,
      passed: deltaAuc >= 0.02 && deltaLift >= 0.1 && comboEpisodeLift >= 1.1,
    },
    caveats: [
      'IO 样本从 2019-12 开始，未覆盖 2015/2018；2020 年 2-3 月疫情冲击在样本内。',
      'PCR 是套保需求与投机交易的混合量，不能单独解释为看空；到期日附近会有跳变，已用 5 日中位数减弱。',
      '只检验了 IO（沪深300），未检验 MO/HO；若要用于中小盘需单独抓取。',
      '中金所 CSV 为静态文件，抓取已限速并缓存；若被封禁，缓存可断点续跑。',
    ],
  };
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
