/**
 * 风险雷达 M0：市场级风险轴的前向回撤检验。
 *
 * 数据（全部真实，不用合成）：
 * - 沪深300 日线：腾讯行情缓存 .bt/hs300.json（2008-01 ~ 2026-11）
 * - 两融历史：东财 RPTA_RZRQ_LSHJ（2010 起，含 RZRQYE / LTSZ / RZYEZB / RZJME10D）
 *
 * 本期只检验有长历史的四轴：
 *   波动（20日已实现波动率分位）
 *   趋势（距60日高点回撤 + 收盘/MA60 分位）
 *   量能（成交量/20日均量分位，作为资金轴代理）
 *   杠杆（两融余额/流通市值 + 20日增速 + 10日融资净买入/余额）
 *
 * 不检验：广度、拥挤、行业资金扩散 —— 上游没有历史，需自建每日快照，见报告 caveats。
 *
 * 前视控制：
 * - 分位基准为过去 252 个观测（不含当日），不足 120 个不计算。
 * - 两融披露滞后一日：信号日 t 只使用日期严格早于 t 的两融行。
 * - 未来收益从 t+1 开始，目标为未来 20 日最大回撤（t+1 ~ t+20）。
 * - 重叠样本用 Newey-West(lag=20)，不宣称朴素 t。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, neweyWestSE, spearman, stdev } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const HS300_FILE = join(ROOT, '.bt', 'hs300.json');
const MARGIN_FILE = join(DATA, 'margin-history.json');
const OUT_FILE = join(DATA, 'risk-m0.json');

const WINDOW = 252;
const MIN_HISTORY = 120;

interface Bar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

interface MarginRow {
  date: string;
  /** 沪深两市融资融券余额，亿元 */
  balance: number;
  /** 两融余额 / 流通市值，% */
  leverRatio: number;
  /** 融资余额 / 流通市值，% */
  financeRatio: number;
  /** 10 日融资净买入，亿元 */
  net10: number;
  net5: number;
  net3: number;
}

interface FeatureRow {
  date: string;
  close: number;
  vol20: number | null;
  dd60: number | null;
  ma60dev: number | null;
  volumeRatio: number | null;
  leverRatio: number | null;
  leverChg20: number | null;
  marginNet10Ratio: number | null;
}

interface RiskRow {
  date: string;
  vol: number | null;
  trend: number | null;
  dd: number | null;
  ma: number | null;
  liquidity: number | null;
  leverage: number | null;
  leverLevel: number | null;
  leverChg: number | null;
  leverNet: number | null;
  composite: number | null;
  resonance: number;
}

interface Obs {
  date: string;
  score: number;
  fwd: number;
  event: boolean;
  year: string;
}

interface Bucket {
  label: string;
  n: number;
  eventRate: number;
  meanFwd: number;
}

interface ThresholdStat {
  threshold: number;
  signalN: number;
  precision: number;
  recall: number;
  falseAlarm: number;
  lift: number;
}

interface EpisodeStat {
  threshold: number;
  episodes: number;
  episodeEventRate: number;
  lift: number;
}

interface YearStat {
  year: string;
  n: number;
  highN: number;
  baseRate: number;
  highRate: number;
  lift: number;
}

interface EvalResult {
  name: string;
  n: number;
  baseRate: number;
  meanFwd: number;
  auc: number;
  rho: number;
  highShare: number;
  buckets: Bucket[];
  highLow: {
    highN: number;
    highRate: number;
    lowN: number;
    lowRate: number;
    lift: number;
    meanDiff: number;
    nwT: number;
  };
  thresholds: ThresholdStat[];
  episodes: EpisodeStat[];
  yearly: YearStat[];
  verdict: string;
}

/* ------------------------------- 基础工具 ------------------------------- */

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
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

/** 过去 252 个观测的 midrank 分位；higherIsRisky=false 时翻转为「越低越危险」 */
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

function meanAvailable(values: (number | null)[]): number | null {
  const valid = values.filter((v): v is number => v !== null);
  return valid.length > 0 ? mean(valid) : null;
}

function auc(scores: number[], labels: boolean[]): number {
  const positive = labels.filter(Boolean).length;
  const negative = labels.length - positive;
  if (positive === 0 || negative === 0) return 0.5;
  const pairs = scores
    .map((score, i) => ({ score, positive: labels[i] }))
    .sort((a, b) => a.score - b.score);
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

/* ------------------------------- 数据读取 ------------------------------- */

function loadBars(): Bar[] {
  const raw = JSON.parse(readFileSync(HS300_FILE, 'utf8')) as [
    string,
    number,
    number,
    number,
    number,
    number,
  ][];
  const map = new Map<string, Bar>();
  for (const row of raw) {
    const [date, open, close, high, low, volume] = row;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(close > 0)) continue;
    map.set(date, { date, open, close, high, low, volume });
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchMarginHistory(): Promise<MarginRow[]> {
  if (existsSync(MARGIN_FILE)) {
    try {
      const cached = JSON.parse(readFileSync(MARGIN_FILE, 'utf8')) as MarginRow[];
      if (Array.isArray(cached) && cached.length > 3000) {
        console.log(`两融历史：缓存 ${cached.length} 行`);
        return cached;
      }
    } catch {
      // 缓存损坏时重新抓取
    }
  }

  const pageSize = 800;
  const map = new Map<string, MarginRow>();
  let total = Number.POSITIVE_INFINITY;
  for (let page = 1; page <= 10; page += 1) {
    const url =
      'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ' +
      '&columns=ALL&sortColumns=DIM_DATE&sortTypes=-1' +
      `&pageNumber=${page}&pageSize=${pageSize}&source=WEB&client=WEB`;
    const response = await fetch(url, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
        referer: 'https://data.eastmoney.com/',
      },
    });
    if (!response.ok) throw new Error(`两融历史 HTTP ${response.status}`);
    const json = (await response.json()) as {
      result?: { count?: number; data?: Record<string, unknown>[] };
    };
    const rows = json.result?.data ?? [];
    total = num(json.result?.count) || total;
    for (const row of rows) {
      const date = String(row.DIM_DATE ?? '').slice(0, 10);
      const balance = num(row.RZRQYE) / 1e8;
      const floatCap = num(row.LTSZ) / 1e8;
      if (!date || !(balance > 0) || !(floatCap > 0)) continue;
      map.set(date, {
        date,
        balance: Math.round(balance * 100) / 100,
        leverRatio: Math.round((balance / floatCap) * 10000) / 100,
        financeRatio: Math.round(num(row.RZYEZB) * 100) / 100,
        net10: Math.round((num(row.RZJME10D) / 1e8) * 100) / 100,
        net5: Math.round((num(row.RZJME5D) / 1e8) * 100) / 100,
        net3: Math.round((num(row.RZJME3D) / 1e8) * 100) / 100,
      });
    }
    if (map.size >= total || rows.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }

  const rows = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (rows.length < 1000) throw new Error(`两融历史不足：${rows.length}`);
  writeFileSync(MARGIN_FILE, JSON.stringify(rows));
  console.log(`两融历史：抓取 ${rows.length} 行`);
  return rows;
}

/** 严格早于 date 的最近一行；两融披露滞后一日，不能用当日值 */
function latestBefore(rows: MarginRow[], date: string): MarginRow | null {
  let lo = 0;
  let hi = rows.length - 1;
  let answer = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].date < date) {
      answer = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return answer >= 0 ? rows[answer] : null;
}

/* ------------------------------- 特征构建 ------------------------------- */

function buildFeatures(bars: Bar[], margin: MarginRow[]): FeatureRow[] {
  const n = bars.length;
  const closes = bars.map((bar) => bar.close);
  const volumes = bars.map((bar) => bar.volume);
  const marginAt = bars.map((bar) => latestBefore(margin, bar.date));
  const returns = new Array<number | null>(n).fill(null);
  for (let i = 1; i < n; i += 1) returns[i] = Math.log(closes[i] / closes[i - 1]);

  return bars.map((bar, i) => {
    let vol20: number | null = null;
    if (i >= 19) {
      const slice = returns.slice(i - 19, i + 1);
      if (slice.every((value): value is number => value !== null)) {
        vol20 = stdev(slice) * Math.sqrt(252);
      }
    }

    let dd60: number | null = null;
    let ma60dev: number | null = null;
    if (i >= 59) {
      let max = Number.NEGATIVE_INFINITY;
      let sum = 0;
      for (let j = i - 59; j <= i; j += 1) {
        max = Math.max(max, closes[j]);
        sum += closes[j];
      }
      dd60 = 1 - closes[i] / max;
      ma60dev = closes[i] / (sum / 60) - 1;
    }

    let volumeRatio: number | null = null;
    if (i >= 19) {
      let sum = 0;
      for (let j = i - 19; j <= i; j += 1) sum += volumes[j];
      const ma = sum / 20;
      if (ma > 0) volumeRatio = volumes[i] / ma - 1;
    }

    const current = marginAt[i];
    const previous20 = i >= 20 ? marginAt[i - 20] : null;
    const leverChg20 =
      current && previous20 && previous20.balance > 0
        ? current.balance / previous20.balance - 1
        : null;
    const marginNet10Ratio =
      current && current.balance > 0 ? current.net10 / current.balance : null;

    return {
      date: bar.date,
      close: bar.close,
      vol20,
      dd60,
      ma60dev,
      volumeRatio,
      leverRatio: current ? current.leverRatio : null,
      leverChg20,
      marginNet10Ratio,
    };
  });
}

function buildRiskSeries(rows: FeatureRow[]): RiskRow[] {
  const vol = rows.map((row) => row.vol20);
  const dd = rows.map((row) => row.dd60);
  const ma = rows.map((row) => row.ma60dev);
  const volume = rows.map((row) => row.volumeRatio);
  const lever = rows.map((row) => row.leverRatio);
  const leverChg = rows.map((row) => row.leverChg20);
  const marginNet = rows.map((row) => row.marginNet10Ratio);

  return rows.map((row, i) => {
    const volScore = pitScore(vol, i, true);
    const ddScore = pitScore(dd, i, true);
    const maScore = pitScore(ma, i, false);
    const trendScore = meanAvailable([ddScore, maScore]);
    const liquidityScore = pitScore(volume, i, false);
    const leverLevelScore = pitScore(lever, i, true);
    const leverChgScore = pitScore(leverChg, i, true);
    const leverNetScore = pitScore(marginNet, i, false);
    const leverageScore = meanAvailable([leverLevelScore, leverChgScore, leverNetScore]);
    const available = [volScore, trendScore, liquidityScore, leverageScore].filter(
      (value): value is number => value !== null,
    );
    // 综合只在四轴齐全时计算：避免 2008-2010 年缺两融数据时用三轴口径污染样本
    const composite = available.length === 4 ? mean(available) : null;
    const resonance = available.filter((value) => value >= 75).length;
    return {
      date: row.date,
      vol: volScore,
      trend: trendScore,
      dd: ddScore,
      ma: maScore,
      liquidity: liquidityScore,
      leverage: leverageScore,
      leverLevel: leverLevelScore,
      leverChg: leverChgScore,
      leverNet: leverNetScore,
      composite,
      resonance,
    };
  });
}

/* ------------------------------- 前向目标 ------------------------------- */

function forwardMDD(closes: number[], t: number, horizon: number): number | null {
  if (t + horizon >= closes.length) return null;
  let min = closes[t + 1];
  for (let i = t + 2; i <= t + horizon; i += 1) min = Math.min(min, closes[i]);
  return min / closes[t] - 1;
}

function buildObs(
  rows: FeatureRow[],
  series: (number | null)[],
  horizon: number,
  eventThreshold: number,
): Obs[] {
  const closes = rows.map((row) => row.close);
  const out: Obs[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const score = series[i];
    if (score === null) continue;
    const fwd = forwardMDD(closes, i, horizon);
    if (fwd === null) continue;
    out.push({
      date: rows[i].date,
      score,
      fwd,
      event: fwd <= eventThreshold,
      year: rows[i].date.slice(0, 4),
    });
  }
  return out;
}

/* ------------------------------- 统计评估 ------------------------------- */

function evaluate(name: string, obs: Obs[]): EvalResult {
  const n = obs.length;
  const events = obs.filter((o) => o.event).length;
  const baseRate = n > 0 ? events / n : 0;
  const scores = obs.map((o) => o.score);
  const forwards = obs.map((o) => o.fwd);
  const aucValue = auc(scores, obs.map((o) => o.event));
  const rho = n >= 3 ? spearman(scores, forwards) : 0;

  const buckets: Bucket[] = [];
  for (let b = 0; b < 5; b += 1) {
    const lo = b * 20;
    const hi = lo + 20;
    const sub = obs.filter((o) => o.score >= lo && (b === 4 ? o.score <= 100 : o.score < hi));
    buckets.push({
      label: `${lo}-${hi}`,
      n: sub.length,
      eventRate: sub.length > 0 ? sub.filter((o) => o.event).length / sub.length : 0,
      meanFwd: sub.length > 0 ? mean(sub.map((o) => o.fwd)) : 0,
    });
  }

  const high = obs.filter((o) => o.score >= 80);
  const low = obs.filter((o) => o.score <= 20);
  const hasBoth = high.length > 0 && low.length > 0;
  const highRate = high.length > 0 ? high.filter((o) => o.event).length / high.length : 0;
  const lowRate = low.length > 0 ? low.filter((o) => o.event).length / low.length : 0;
  const meanDiff = hasBoth
    ? mean(high.map((o) => o.fwd)) - mean(low.map((o) => o.fwd))
    : 0;
  const seHigh = high.length > 1 ? neweyWestSE(high.map((o) => o.fwd), 20) : 0;
  const seLow = low.length > 1 ? neweyWestSE(low.map((o) => o.fwd), 20) : 0;
  const nwT = hasBoth && (seHigh > 0 || seLow > 0) ? meanDiff / Math.hypot(seHigh, seLow) : 0;
  const lift = baseRate > 0 ? highRate / baseRate : 0;

  const thresholds: ThresholdStat[] = [60, 70, 75, 80, 85, 90].map((threshold) => {
    const signal = obs.filter((o) => o.score >= threshold);
    const hits = signal.filter((o) => o.event).length;
    const precision = signal.length > 0 ? hits / signal.length : 0;
    return {
      threshold,
      signalN: signal.length,
      precision,
      recall: events > 0 ? hits / events : 0,
      falseAlarm: 1 - precision,
      lift: baseRate > 0 ? precision / baseRate : 0,
    };
  });

  const episodes: EpisodeStat[] = [75, 80, 85].map((threshold) => {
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
  const yearly: YearStat[] = years.map((year) => {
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

  let verdict = '无区分度';
  if (n < 200) verdict = '样本不足';
  else if (high.length < 20 || low.length < 20) verdict = '分组样本不足';
  else if (aucValue >= 0.55 && lift >= 1.2 && nwT <= -2) verdict = '可用（方向成立）';
  else if (aucValue >= 0.55 && lift >= 1.2) verdict = '有区分度，显著性不足';
  else if (aucValue <= 0.45) verdict = '方向相反，需翻转后重新预注册';

  return {
    name,
    n,
    baseRate,
    meanFwd: n > 0 ? mean(forwards) : 0,
    auc: aucValue,
    rho,
    highShare: n > 0 ? high.length / n : 0,
    buckets,
    highLow: {
      highN: high.length,
      highRate,
      lowN: low.length,
      lowRate,
      lift,
      meanDiff,
      nwT,
    },
    thresholds,
    episodes,
    yearly,
    verdict,
  };
}

/* ------------------------------- 输出 ------------------------------- */

const pct = (value: number) => `${(value * 100).toFixed(2)}%`;
const pct1 = (value: number) => `${(value * 100).toFixed(1)}%`;

function printEval(result: EvalResult, detail: 'full' | 'compact' = 'full') {
  console.log(`\n=== ${result.name} ===`);
  console.log(
    `n=${result.n} · 基础事件率 ${pct1(result.baseRate)} · 平均未来MDD ${pct(result.meanFwd)} · AUC ${result.auc.toFixed(3)} · ρ ${result.rho.toFixed(3)}`,
  );
  console.log(
    `≥80 组 n=${result.highLow.highN}（占 ${pct1(result.highShare)}）事件率 ${pct1(result.highLow.highRate)} · ≤20 组 n=${result.highLow.lowN} 事件率 ${pct1(result.highLow.lowRate)} · lift ${result.highLow.lift.toFixed(2)} · 均值差 ${pct(result.highLow.meanDiff)} · NW-t ${result.highLow.nwT.toFixed(2)}`,
  );
  if (detail === 'compact') {
    console.log(`结论: ${result.verdict}`);
    return;
  }
  console.log('分桶:');
  for (const bucket of result.buckets) {
    console.log(
      `  ${bucket.label.padEnd(6)} n=${String(bucket.n).padStart(4)} 事件率 ${pct1(bucket.eventRate).padStart(6)} 平均MDD ${pct(bucket.meanFwd).padStart(7)}`,
    );
  }
  console.log('阈值:');
  for (const threshold of result.thresholds) {
    console.log(
      `  ≥${threshold.threshold} 信号日 ${String(threshold.signalN).padStart(4)} · 精确率 ${pct1(threshold.precision).padStart(6)} · 召回率 ${pct1(threshold.recall).padStart(6)} · 误报率 ${pct1(threshold.falseAlarm).padStart(6)} · lift ${threshold.lift.toFixed(2)}`,
    );
  }
  console.log('分段（连续高分合并为一个预警段）:');
  for (const episode of result.episodes) {
    console.log(
      `  ≥${episode.threshold} 预警段 ${String(episode.episodes).padStart(3)} 个 · 段后事件率 ${pct1(episode.episodeEventRate)} · lift ${episode.lift.toFixed(2)}`,
    );
  }
  console.log(`结论: ${result.verdict}`);
}

function printSummary(results: Record<string, EvalResult>) {
  console.log('\n=== 汇总（目标：未来20日MDD≤-5%） ===');
  console.log('轴          n     基础率    AUC    ≥80事件率   lift    NW-t   结论');
  for (const result of Object.values(results)) {
    console.log(
      `${result.name.padEnd(10)} ${String(result.n).padStart(5)} ${pct1(result.baseRate).padStart(7)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highLow.highRate).padStart(9)} ${result.highLow.lift.toFixed(2).padStart(7)} ${result.highLow.nwT.toFixed(2).padStart(7)}  ${result.verdict}`,
    );
  }
}

function printRegime(high: EvalResult, low: EvalResult) {
  console.log('\n=== 状态条件：综合分（20日MDD≤-5%） ===');
  console.log('状态          n     基础率   AUC    ≥80事件率   lift    NW-t');
  for (const result of [high, low]) {
    const rate = result.highLow.highN > 0 ? pct1(result.highLow.highRate) : '—';
    const lift = result.highLow.highN > 0 ? result.highLow.lift.toFixed(2) : '—';
    const nwT = result.highLow.highN > 0 ? result.highLow.nwT.toFixed(2) : '—';
    console.log(
      `${result.name.padEnd(12)} ${String(result.n).padStart(5)} ${pct1(result.baseRate).padStart(7)} ${result.auc.toFixed(3).padStart(7)} ${rate.padStart(9)} ${lift.padStart(7)} ${nwT.padStart(7)}`,
    );
  }
}

/** 增量检验：综合分是否比单波动轴提供更多信息，而不是只代理「当前高波动」 */
function printIncrement(vol: EvalResult, composite: EvalResult) {
  console.log('\n=== 增量检验（20日MDD≤-8%） ===');
  console.log('信号        AUC    ≥80事件率   lift    NW-t');
  for (const result of [vol, composite]) {
    console.log(
      `${result.name.replace(' · 20日MDD≤-8%', '').padEnd(10)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highLow.highRate).padStart(9)} ${result.highLow.lift.toFixed(2).padStart(7)} ${result.highLow.nwT.toFixed(2).padStart(7)}`,
    );
  }
}

function printYearly(result: EvalResult) {
  console.log(`\n${result.name} · 分年（≥80 组）:`);
  console.log('  年份   样本   高分日   高分事件率   年内基础率   lift');
  for (const year of result.yearly) {
    console.log(
      `  ${year.year}  ${String(year.n).padStart(4)}  ${String(year.highN).padStart(4)}  ${pct1(year.highRate).padStart(9)}  ${pct1(year.baseRate).padStart(9)}  ${year.lift.toFixed(2)}`,
    );
  }
}

async function main() {
  console.log('风险雷达 M0 · 真实历史前向回撤检验');
  const bars = loadBars();
  console.log(`沪深300：${bars.length} 根日K · ${bars[0].date} ~ ${bars[bars.length - 1].date}`);

  const margin = await fetchMarginHistory();
  console.log(`两融：${margin.length} 行 · ${margin[0].date} ~ ${margin[margin.length - 1].date}`);

  const features = buildFeatures(bars, margin);
  const risk = buildRiskSeries(features);

  const axisSeries = {
    波动: risk.map((row) => row.vol),
    趋势: risk.map((row) => row.trend),
    '趋势-回撤': risk.map((row) => row.dd),
    '趋势-均线': risk.map((row) => row.ma),
    量能: risk.map((row) => row.liquidity),
    杠杆: risk.map((row) => row.leverage),
    '杠杆-水平': risk.map((row) => row.leverLevel),
    '杠杆-增速': risk.map((row) => row.leverChg),
    '杠杆-净买入': risk.map((row) => row.leverNet),
    综合: risk.map((row) => row.composite),
    共振强度: risk.map((row) => (row.composite === null ? null : row.resonance * 25)),
  };

  const primary = Object.fromEntries(
    Object.entries(axisSeries).map(([name, series]) => [
      name,
      evaluate(name, buildObs(features, series, 20, -0.05)),
    ]),
  ) as Record<string, EvalResult>;

  printSummary(primary);
  printEval(primary['综合']);
  printYearly(primary['综合']);

  const compositeSeries = axisSeries['综合'];
  const severe = evaluate('综合 · 20日MDD≤-8%', buildObs(features, compositeSeries, 20, -0.08));
  const severeVol = evaluate('波动 · 20日MDD≤-8%', buildObs(features, axisSeries['波动'], 20, -0.08));
  const extreme = evaluate('综合 · 20日MDD≤-10%', buildObs(features, compositeSeries, 20, -0.10));
  const short = evaluate('综合 · 10日MDD≤-4%', buildObs(features, compositeSeries, 10, -0.04));
  printEval(severe);
  printEval(extreme, 'compact');
  printEval(short, 'compact');
  printIncrement(severeVol, severe);

  // 状态条件：用信号日当天的波动分位切分，不引入未来信息。
  const volByDate = new Map(risk.map((row) => [row.date, row.vol]));
  const compositeObs = buildObs(features, compositeSeries, 20, -0.05);
  const highVolObs = compositeObs.filter((obs) => {
    const value = volByDate.get(obs.date);
    return value !== null && value !== undefined && value >= 50;
  });
  const lowVolObs = compositeObs.filter((obs) => {
    const value = volByDate.get(obs.date);
    return value !== null && value !== undefined && value < 50;
  });
  const highVol = evaluate('高波动状态', highVolObs);
  const lowVol = evaluate('低波动状态', lowVolObs);
  printRegime(highVol, lowVol);

  const sample = primary['综合'];
  const report = {
    generatedAt: new Date().toISOString(),
    data: {
      index: '沪深300（腾讯日K，.bt/hs300.json）',
      margin: '东财 RPTA_RZRQ_LSHJ（两融余额/流通市值/融资净买入）',
      note: '两融披露滞后一日，信号日只使用严格早于该日的两融行；分位基准为过去252个观测（不含当日）；综合分只在四轴齐全时计算。',
    },
    config: {
      window: WINDOW,
      minHistory: MIN_HISTORY,
      primary: { horizon: 20, event: -0.05 },
      severe: { horizon: 20, event: -0.08 },
      extreme: { horizon: 20, event: -0.10 },
      short: { horizon: 10, event: -0.04 },
    },
    sample: {
      bars: bars.length,
      start: bars[0].date,
      end: bars[bars.length - 1].date,
      marginStart: margin[0].date,
      marginEnd: margin[margin.length - 1].date,
      compositeStart: compositeObs[0]?.date,
      compositeEnd: compositeObs.at(-1)?.date,
      compositeDays: sample.n,
    },
    axes: primary,
    severe,
    severeVol,
    extreme,
    short,
    regime: { highVol, lowVol },
    caveats: [
      '广度、拥挤、行业资金扩散没有历史数据，本期未检验；需每日落盘快照，攒够120~250个交易日后重跑。',
      '资金轴以沪深300成交量/20日均量代理，不是主力净流入；东财指数资金流接口只保留最近120个交易日。',
      '杠杆轴使用两融余额/流通市值、20日增速、10日融资净买入；两融只是场内杠杆的一部分，不含场外配资与质押。',
      'AUC/事件率是描述性统计，不构成可交易收益；重叠样本已用 NW(lag=20)，但分组子样本的 NW 为近似。',
      `样本为沪深300，综合分 ${sample.n} 个有效信号日（${compositeObs[0]?.date} ~ ${compositeObs.at(-1)?.date}）；中小盘风格需要单独复核。`,
      '波动分桶非单调：80-100 分位的事件率低于 60-80 分位，提示极端高波动可能已接近出清，不能把线性高分直接解释为"更危险"。',
    ],
  };

  writeFileSync(OUT_FILE, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
