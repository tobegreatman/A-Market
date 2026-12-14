/**
 * 风险雷达 M0.5：股指期货基差的增量检验。
 *
 * 问题：M0 的四轴（波动/趋势/量能/杠杆）在控制波动状态后没有增量信息。
 * 本脚本检验一个真正带「预期」属性的领先数据：股指期货基差。
 *
 * 数据（全部真实公开数据）：
 * - 期货：新浪 InnerFuturesNewService.getDailyKLine，IF0/IC0/IM0/IH0 连续主力
 * - 现货：新浪 CN_MarketData.getKLineData，沪深300/中证500/中证1000/上证50
 *
 * 口径：
 * - 基差 =（期货收盘 / 现货收盘 - 1）× 100，负值为贴水。
 * - 连续主力在换月附近有跳空，使用 5 日中位数平滑；5 日变化另做一个信号。
 * - 基差越低（贴水越深）→ 套保/看空需求越强 → 风险分越高。
 * - 分位基准为过去 252 个观测（不含当日），不足 120 个不计算。
 * - 目标为对应现货指数未来 20 日最大回撤（t+1 ~ t+20），重叠样本 NW(lag=20)。
 *
 * 增量标准（预注册）：
 * - 组合（波动+基差）相对单波动：AUC 提升 ≥0.02、≥80 组 lift 提升 ≥0.10、
 *   且组合的 ≥80 预警段 lift ≥1.10，才算「基差有增量」。
 * - 不满足则不进入页面，避免把同步指标包装成领先信号。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, neweyWestSE, spearman, stdev } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const OUT_FILE = join(DATA, 'risk-lead-m05.json');

const WINDOW = 252;
const MIN_HISTORY = 120;

interface Bar {
  date: string;
  close: number;
}

interface Obs {
  date: string;
  score: number;
  fwd: number;
  event: boolean;
  year: string;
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
  thresholds: ThresholdStat[];
  episodes: EpisodeStat[];
  yearly: { year: string; n: number; highN: number; baseRate: number; highRate: number; lift: number }[];
  verdict: string;
}

interface PairResult {
  name: string;
  future: string;
  spot: string;
  start: string;
  end: string;
  n: number;
  /** 对应现货收盘 */
  spotClose: number[];
  dates: string[];
  volScore: (number | null)[];
  basisScore: (number | null)[];
  basisChgScore: (number | null)[];
  comboScore: (number | null)[];
  basisMedian5: (number | null)[];
}

const PAIRS = [
  { name: 'IF/沪深300', future: 'IF0', spot: 'sh000300' },
  { name: 'IC/中证500', future: 'IC0', spot: 'sh000905' },
  { name: 'IM/中证1000', future: 'IM0', spot: 'sh000852' },
  { name: 'IH/上证50', future: 'IH0', spot: 'sh000016' },
];

/* ------------------------------- 基础工具 ------------------------------- */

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

/** 过去 252 个观测的 midrank；higherIsRisky=false 表示读数越低风险越高 */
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

/* ------------------------------- 数据抓取 ------------------------------- */

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  referer: 'https://finance.sina.com.cn',
};

function parseFutures(text: string): Bar[] {
  const start = text.indexOf('([');
  const end = text.lastIndexOf('])');
  if (start < 0 || end < 0) return [];
  const rows = JSON.parse(text.slice(start + 1, end + 1)) as Record<string, string>[];
  return rows
    .map((row) => ({ date: String(row.d ?? ''), close: Number(row.c) }))
    .filter((bar) => /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && bar.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function parseSpot(text: string): Bar[] {
  const rows = JSON.parse(text) as Record<string, string>[];
  return rows
    .map((row) => ({ date: String(row.day ?? ''), close: Number(row.close) }))
    .filter((bar) => /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && bar.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function loadBars(kind: 'future' | 'spot', symbol: string): Promise<Bar[]> {
  const file = join(DATA, `lead-${kind}-${symbol}.json`);
  if (existsSync(file)) {
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8')) as Bar[];
      if (cached.length > 100) {
        console.log(`  ${kind} ${symbol}: 缓存 ${cached.length}`);
        return cached;
      }
    } catch {
      // 重新抓取
    }
  }

  const url =
    kind === 'future'
      ? `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_${symbol}=/InnerFuturesNewService.getDailyKLine?symbol=${symbol}`
      : `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=3000`;
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`${kind} ${symbol} HTTP ${response.status}`);
  const text = await response.text();
  const bars = kind === 'future' ? parseFutures(text) : parseSpot(text);
  if (bars.length < 100) throw new Error(`${kind} ${symbol} 数据不足：${bars.length}`);
  writeFileSync(file, JSON.stringify(bars));
  console.log(`  ${kind} ${symbol}: 抓取 ${bars.length}`);
  return bars;
}

/* ------------------------------- 特征与评分 ------------------------------- */

async function buildPair(pair: (typeof PAIRS)[number]): Promise<PairResult> {
  const [spot, future] = await Promise.all([
    loadBars('spot', pair.spot),
    loadBars('future', pair.future),
  ]);
  const spotMap = new Map(spot.map((bar) => [bar.date, bar.close]));
  const futureMap = new Map(future.map((bar) => [bar.date, bar.close]));
  const dates = [...spotMap.keys()].filter((date) => futureMap.has(date)).sort();
  const spotClose = dates.map((date) => spotMap.get(date) as number);

  const basis = dates.map((date, i) => ((futureMap.get(date) as number) / spotClose[i] - 1) * 100);
  const basisMedian5 = basis.map((_, i) => (i >= 4 ? median(basis.slice(i - 4, i + 1)) : null));
  const basisChg5 = basisMedian5.map((value, i) =>
    i >= 5 && value !== null && basisMedian5[i - 5] !== null ? value - (basisMedian5[i - 5] as number) : null,
  );

  const returns = new Array<number | null>(dates.length).fill(null);
  for (let i = 1; i < dates.length; i += 1) returns[i] = Math.log(spotClose[i] / spotClose[i - 1]);
  const vol20 = dates.map((_, i) => {
    if (i < 19) return null;
    const slice = returns.slice(i - 19, i + 1);
    return slice.every((value): value is number => value !== null)
      ? stdev(slice) * Math.sqrt(252)
      : null;
  });

  const volScore = dates.map((_, i) => pitScore(vol20, i, true));
  const basisScore = dates.map((_, i) => pitScore(basisMedian5, i, false));
  const basisChgScore = dates.map((_, i) => pitScore(basisChg5, i, false));
  const comboScore = dates.map((_, i) => meanAvailable([volScore[i], basisScore[i]]));

  return {
    name: pair.name,
    future: pair.future,
    spot: pair.spot,
    start: dates[0],
    end: dates[dates.length - 1],
    n: dates.length,
    spotClose,
    dates,
    volScore,
    basisScore,
    basisChgScore,
    comboScore,
    basisMedian5,
  };
}

function buildObs(pair: PairResult, series: (number | null)[], horizon: number, eventThreshold: number): Obs[] {
  const out: Obs[] = [];
  for (let i = 0; i < pair.dates.length; i += 1) {
    const score = series[i];
    if (score === null) continue;
    const fwd = forwardMDD(pair.spotClose, i, horizon);
    if (fwd === null) continue;
    out.push({
      date: pair.dates[i],
      score,
      fwd,
      event: fwd <= eventThreshold,
      year: pair.dates[i].slice(0, 4),
    });
  }
  return out;
}

/* ------------------------------- 评估 ------------------------------- */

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

  const thresholds: ThresholdStat[] = [60, 70, 75, 80, 85, 90].map((threshold) => {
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
    thresholds,
    episodes,
    yearly,
    verdict,
  };
}

/* ------------------------------- 输出 ------------------------------- */

const pct = (value: number) => `${(value * 100).toFixed(2)}%`;
const pct1 = (value: number) => `${(value * 100).toFixed(1)}%`;

function printPairSummary(pairs: { pair: PairResult; results: Record<string, EvalResult> }[]) {
  console.log('\n=== -8% 分对结果（目标：对应现货未来20日MDD≤-8%） ===');
  console.log('配对          信号         n    AUC   ≥80事件率  lift   NW-t  段后事件率 段lift  判定');
  for (const { pair, results } of pairs) {
    for (const [signal, result] of Object.entries(results)) {
      const episode = result.episodes.find((item) => item.threshold === 80);
      console.log(
        `${pair.name.padEnd(12)}${signal.padEnd(9)}${String(result.n).padStart(5)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highRate).padStart(9)} ${result.lift.toFixed(2).padStart(6)} ${result.nwT.toFixed(2).padStart(6)} ${pct1(episode?.episodeEventRate ?? 0).padStart(9)} ${(episode?.lift ?? 0).toFixed(2).padStart(6)}  ${result.verdict}`,
      );
    }
  }
}

function printIncremental(pairs: { pair: PairResult; results: Record<string, EvalResult> }[]) {
  console.log('\n=== 增量检验：波动+基差 vs 单波动（-8%） ===');
  console.log('配对          ΔAUC   Δlift  组合段lift  结论');
  for (const { pair, results } of pairs) {
    const vol = results['波动'];
    const combo = results['波动+基差'];
    const deltaAuc = combo.auc - vol.auc;
    const deltaLift = combo.lift - vol.lift;
    const episode = combo.episodes.find((item) => item.threshold === 80);
    const episodeLift = episode?.lift ?? 0;
    const verdict =
      deltaAuc >= 0.02 && deltaLift >= 0.1 && episodeLift >= 1.1
        ? '有增量'
        : '无增量';
    console.log(
      `${pair.name.padEnd(12)} ${deltaAuc.toFixed(3).padStart(6)} ${deltaLift.toFixed(2).padStart(6)} ${episodeLift.toFixed(2).padStart(9)}  ${verdict}`,
    );
  }
}

async function main() {
  console.log('风险雷达 M0.5 · 股指期货基差增量检验');
  console.log('数据：新浪期货连续主力 + 新浪现货指数；基差=期货/现货-1，5日中位数平滑。');

  const pairs: { pair: PairResult; results: Record<string, EvalResult> }[] = [];
  for (const spec of PAIRS) {
    const pair = await buildPair(spec);
    const results = {
      波动: evaluate('波动', buildObs(pair, pair.volScore, 20, -0.08)),
      基差: evaluate('基差', buildObs(pair, pair.basisScore, 20, -0.08)),
      基差变化: evaluate('基差变化', buildObs(pair, pair.basisChgScore, 20, -0.08)),
      '波动+基差': evaluate('波动+基差', buildObs(pair, pair.comboScore, 20, -0.08)),
    };
    pairs.push({ pair, results });
    console.log(`\n${pair.name}：${pair.start} ~ ${pair.end}，交集 ${pair.n} 天`);
  }

  printPairSummary(pairs);
  printIncremental(pairs);

  const report = {
    generatedAt: new Date().toISOString(),
    data: {
      future: '新浪 InnerFuturesNewService.getDailyKLine（IF0/IC0/IM0/IH0 连续主力）',
      spot: '新浪 CN_MarketData.getKLineData（sh000300/sh000905/sh000852/sh000016）',
      note: '基差=（期货收盘/现货收盘-1）×100；5日中位数平滑换月跳空；分位基准为过去252个观测（不含当日）；对应现货未来20日MDD。',
    },
    config: {
      window: WINDOW,
      minHistory: MIN_HISTORY,
      horizon: 20,
      event: -0.08,
      incrementalStandard: 'ΔAUC≥0.02 且 Δlift≥0.10 且 组合≥80段lift≥1.10',
    },
    pairs: pairs.map(({ pair, results }) => ({
      name: pair.name,
      future: pair.future,
      spot: pair.spot,
      sample: { start: pair.start, end: pair.end, days: pair.n },
      results,
      tests: {
        '5%': Object.fromEntries(
          Object.entries({
            波动: pair.volScore,
            基差: pair.basisScore,
            基差变化: pair.basisChgScore,
            '波动+基差': pair.comboScore,
          }).map(([name, series]) => [name, evaluate(name, buildObs(pair, series, 20, -0.05))]),
        ),
        '10%': Object.fromEntries(
          Object.entries({
            波动: pair.volScore,
            基差: pair.basisScore,
            基差变化: pair.basisChgScore,
            '波动+基差': pair.comboScore,
          }).map(([name, series]) => [name, evaluate(name, buildObs(pair, series, 20, -0.10))]),
        ),
      },
    })),
    caveats: [
      '连续主力在换月附近有跳空，5日中位数只能减弱、不能完全消除；更严谨的做法是用当月/次月合约分别计算年化基差。',
      'IF/IC/IH 样本从 2017-01 开始，IM 从 2022-07 开始，未覆盖 2015 年杠杆牛熊，结论对极端 regime 需要外推验证。',
      '基差是市场预期与套保需求的混合量，不能单独解释为「看空」；贴水也可能来自对冲盘、分红、资金成本。',
      '本期只检验日频基差，不包含期权隐含波动率、PCR、信用利差；这些需要另外的数据源与 M0.5 脚本。',
    ],
  };

  writeFileSync(OUT_FILE, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
