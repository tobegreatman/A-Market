/**
 * 风险雷达 M0.5c：信用利差的增量检验。
 *
 * 数据：中国债券信息网「国债及其他债券收益率曲线」历史数据
 *   https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery
 *   - 中债国债收益率曲线（10Y）
 *   - 中债中短期票据收益率曲线(AAA)（10Y）
 * 信用利差 = AAA 10Y - 国债 10Y（bp）。
 *
 * 口径：
 * - 每年一次请求，解析 HTML 表格；页面限制单次查询最长 1 年。
 * - 利差用 5 日中位数平滑；20 日变化 = 当日利差 - 20 个交易日前利差。
 * - 信号日只使用严格早于该日的利差（中债日终数据，保守滞后一日）。
 * - 分位基准为过去 252 个观测（不含当日）。
 * - 目标：沪深300 未来 20 日最大回撤（t+1 ~ t+20），重叠样本 NW(lag=20)。
 *
 * 预注册方向：
 * - 利差越高 / 20 日走阔越多 = 信用风险溢价上升 = 风险分越高。
 * - 若 AUC < 0.45，说明方向相反，只能作为反向假设，不能直接采用。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, neweyWestSE, spearman, stdev } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const HS300_FILE = join(ROOT, '.bt', 'hs300.json');
const CREDIT_FILE = join(DATA, 'credit-spread.json');
const OUT_FILE = join(DATA, 'risk-credit-m05.json');

const YEARS = Array.from({ length: 17 }, (_, i) => 2010 + i);
const WINDOW = 252;
const MIN_HISTORY = 120;

interface Bar {
  date: string;
  close: number;
}

interface CreditRow {
  date: string;
  gov10y: number;
  aaa10y: number;
  spreadBp: number;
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

/* ------------------------------- 抓取与解析 ------------------------------- */

function parseYear(html: string): CreditRow[] {
  const map = new Map<string, { gov?: number; aaa?: number }>();
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)];
  for (const row of rows) {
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

  const out: CreditRow[] = [];
  for (const [date, entry] of map) {
    if (!entry.gov || !entry.aaa) continue;
    out.push({
      date,
      gov10y: entry.gov,
      aaa10y: entry.aaa,
      spreadBp: Math.round((entry.aaa - entry.gov) * 10000) / 100,
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchYear(year: number): Promise<CreditRow[]> {
  const url =
    'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery' +
    `?endDate=${year}-12-31&gjqx=0&locale=cn_ZH&qxId=ycqx&startDate=${year}-01-01`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          referer: 'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/more?locale=cn_ZH',
        },
        signal: AbortSignal.timeout(45000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const rows = parseYear(await response.text());
      if (rows.length < 100) throw new Error(`解析不足：${rows.length} 天`);
      return rows;
    } catch (error) {
      lastError = error;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function loadCredit(): Promise<CreditRow[]> {
  const map = new Map<string, CreditRow>();
  if (existsSync(CREDIT_FILE)) {
    try {
      const cached = JSON.parse(readFileSync(CREDIT_FILE, 'utf8')) as CreditRow[];
      for (const row of cached) map.set(row.date, row);
      if (map.size > 0) console.log(`信用利差缓存：${map.size} 天`);
    } catch {
      // 缓存损坏时重建
    }
  }

  const writeCache = () => {
    const rows = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
    writeFileSync(CREDIT_FILE, JSON.stringify(rows));
    return rows;
  };

  for (const year of YEARS) {
    const existing = [...map.keys()].filter((date) => date.startsWith(`${year}-`)).length;
    if (existing >= 200) {
      console.log(`  ${year}: 缓存 ${existing} 天`);
      continue;
    }
    const startedAt = Date.now();
    try {
      const rows = await fetchYear(year);
      for (const row of rows) map.set(row.date, row);
      writeCache();
      console.log(`  ${year}: ${rows.length} 天（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
    } catch (error) {
      console.warn(
        `  ${year}: 失败 ${error instanceof Error ? error.message : String(error)}（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
      );
    }
    await sleep(250);
  }

  const rows = writeCache();
  if (rows.length < 3000) throw new Error(`信用利差数据不足：${rows.length}`);
  console.log(`信用利差缓存写入：${rows.length} 天`);
  return rows;
}

/** 严格早于 date 的最近利差；中债为日终数据，保守滞后一日 */
function latestBefore(rows: CreditRow[], date: string): CreditRow | null {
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
  console.log('风险雷达 M0.5c · 信用利差增量检验');
  const credit = await loadCredit();
  const bars = (JSON.parse(readFileSync(HS300_FILE, 'utf8')) as [string, number, number, number, number, number][])
    .map((row) => ({ date: row[0], close: row[2] }))
    .filter((bar) => /^\d{4}-\d{2}-\d{2}$/.test(bar.date) && bar.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  const barsAfter = bars.filter((bar) => bar.date >= credit[0].date);
  const dates = barsAfter.map((bar) => bar.date);
  const closes = barsAfter.map((bar) => bar.close);
  console.log(`沪深300：${dates[0]} ~ ${dates.at(-1)}，${dates.length} 天`);

  const spread: (number | null)[] = [];
  for (const date of dates) {
    const row = latestBefore(credit, date);
    spread.push(row ? row.spreadBp : null);
  }
  const spread5 = spread.map((value, i) => {
    if (i < 4) return null;
    const window = spread.slice(i - 4, i + 1).filter((v): v is number => v !== null);
    return window.length >= 3 ? median(window) : null;
  });
  const spreadChg20 = spread5.map((value, i) =>
    i >= 20 && value !== null && spread5[i - 20] !== null ? value - (spread5[i - 20] as number) : null,
  );

  const returns = new Array<number | null>(dates.length).fill(null);
  for (let i = 1; i < dates.length; i += 1) returns[i] = Math.log(closes[i] / closes[i - 1]);
  const vol20 = dates.map((_, i) => {
    if (i < 19) return null;
    const slice = returns.slice(i - 19, i + 1);
    return slice.every((value): value is number => value !== null) ? stdev(slice) * Math.sqrt(252) : null;
  });

  const volScore = dates.map((_, i) => pitScore(vol20, i, true));
  const spreadScore = dates.map((_, i) => pitScore(spread5, i, true));
  const spreadChgScore = dates.map((_, i) => pitScore(spreadChg20, i, true));
  const combo = dates.map((_, i) => meanAvailable([volScore[i], spreadScore[i]]));

  const reports: Record<string, Record<string, EvalResult>> = {};
  for (const [label, threshold] of [
    ['-5%', -0.05],
    ['-8%', -0.08],
    ['-10%', -0.10],
  ] as const) {
    reports[label] = {
      波动: evaluate('波动', buildObs(dates, closes, volScore, 20, threshold)),
      信用利差: evaluate('信用利差', buildObs(dates, closes, spreadScore, 20, threshold)),
      利差变化: evaluate('利差变化', buildObs(dates, closes, spreadChgScore, 20, threshold)),
      '波动+利差': evaluate('波动+利差', buildObs(dates, closes, combo, 20, threshold)),
    };
  }

  const validSpread = spread5.filter((value): value is number => value !== null);
  console.log(
    `利差：${Math.min(...validSpread).toFixed(1)} ~ ${Math.max(...validSpread).toFixed(1)} bp，中位 ${median(validSpread).toFixed(1)} bp`,
  );

  for (const label of ['-8%', '-10%']) {
    console.log(`\n=== ${label} 分信号（沪深300，未来20日MDD） ===`);
    console.log('信号        n    AUC   ≥80事件率  lift   NW-t  段后事件率 段lift  判定');
    for (const result of Object.values(reports[label])) {
      const episode = result.episodes.find((item) => item.threshold === 80);
      console.log(
        `${result.name.padEnd(10)}${String(result.n).padStart(5)} ${result.auc.toFixed(3).padStart(7)} ${pct1(result.highRate).padStart(9)} ${result.lift.toFixed(2).padStart(6)} ${result.nwT.toFixed(2).padStart(6)} ${pct1(episode?.episodeEventRate ?? 0).padStart(9)} ${(episode?.lift ?? 0).toFixed(2).padStart(6)}  ${result.verdict}`,
      );
    }
  }

  const severe = reports['-8%'];
  const vol = severe['波动'];
  const creditResult = severe['信用利差'];
  const comboResult = severe['波动+利差'];
  const comboEpisode = comboResult.episodes.find((item) => item.threshold === 80);
  const deltaAuc = comboResult.auc - vol.auc;
  const deltaLift = comboResult.lift - vol.lift;
  const comboEpisodeLift = comboEpisode?.lift ?? 0;

  console.log('\n=== 增量检验（-8%） ===');
  console.log(`单波动 AUC=${vol.auc.toFixed(3)} · lift=${vol.lift.toFixed(2)}`);
  console.log(`信用利差 AUC=${creditResult.auc.toFixed(3)} · lift=${creditResult.lift.toFixed(2)}`);
  console.log(
    `波动+利差 AUC=${comboResult.auc.toFixed(3)} · lift=${comboResult.lift.toFixed(2)} · ΔAUC=${deltaAuc.toFixed(3)} · Δlift=${deltaLift.toFixed(2)} · 段lift=${comboEpisodeLift.toFixed(2)}`,
  );
  console.log(
    deltaAuc >= 0.02 && deltaLift >= 0.1 && comboEpisodeLift >= 1.1
      ? '结论：信用利差有增量，可进入下一轮（仍需扩样本/换口径复核）'
      : '结论：信用利差无增量，不进入风险雷达',
  );

  const report = {
    generatedAt: new Date().toISOString(),
    data: {
      source: '中国债券信息网 国债及其他债券收益率曲线历史数据',
      series: '中债中短期票据收益率曲线(AAA) 10Y - 中债国债收益率曲线 10Y',
      note: '利差单位 bp；5日中位数平滑；信号日只使用严格早于该日的中债数据；分位基准252日；目标为沪深300未来20日MDD。',
    },
    sample: {
      start: dates[0],
      end: dates.at(-1),
      days: dates.length,
      creditStart: credit[0].date,
      creditEnd: credit[credit.length - 1].date,
      spreadMin: Math.min(...validSpread),
      spreadMax: Math.max(...validSpread),
      spreadMedian: median(validSpread),
    },
    events: reports,
    incremental: {
      volAuc: vol.auc,
      volLift: vol.lift,
      creditAuc: creditResult.auc,
      creditLift: creditResult.lift,
      comboAuc: comboResult.auc,
      comboLift: comboResult.lift,
      deltaAuc,
      deltaLift,
      comboEpisodeLift,
      passed: deltaAuc >= 0.02 && deltaLift >= 0.1 && comboEpisodeLift >= 1.1,
    },
    caveats: [
      '信用利差是宏观慢变量，20 日窗口可能过短；即使 AUC 不高，也不代表对 60/120 日无信息。',
      '中短期票据 AAA 10Y 在 2010 年前后样本较少；2010 年初期数据需检查。',
      '利差走阔可能同时反映信用风险与流动性/供给冲击，不能单独解释为股市风险。',
      '沪深300 与信用债的投资者结构不同，传导时滞可能超过 20 日。',
    ],
  };
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${OUT_FILE}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
