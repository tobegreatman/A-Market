/**
 * 回测内核：截面 IC、分层收益、Newey-West 显著性。
 *
 * 设计约束：
 * 1. 纯函数、无 IO、无随机 —— 同样的面板必须得到同样的数字。
 * 2. 不做前视：分数只用 t 日收盘可得信息，收益从 t+1 起算。
 * 3. 重叠样本一定配 Newey-West 标准误；日频 IC 有自相关，朴素 t 会系统性高估显著性。
 */

export const BACKTEST_VERSION = 'v1.0';

export interface PanelObservation {
  /** 信号日（该日收盘后可得分数） */
  date: string;
  asset: string;
  /** 截面分数 */
  score: number;
  /** 未来收益（小数，正为涨），必须从信号日之后开始 */
  forward: number;
}

export interface IcPoint {
  date: string;
  ic: number;
  n: number;
}

export interface SeriesStats {
  n: number;
  mean: number;
  std: number;
  /** 朴素 t = mean / (std / sqrt(n)) */
  t: number;
  /** Newey-West(HAC) 调整后的 t */
  nwT: number;
  /** ICIR = mean / std */
  icir: number;
  /** 正值占比 */
  positive: number;
}

export interface LayerPoint {
  date: string;
  /** 从低到高，layers[0] 为分数最低组 */
  means: number[];
  counts: number[];
}

export interface LayerStats {
  groups: number;
  /** 各组平均期间收益（小数） */
  means: number[];
  /** 各组 Newey-West t */
  ts: number[];
  /** 组序号与组均值的 Spearman，衡量单调性 */
  monotonicity: number;
  /** 最高组 - 最低组，每期平均 */
  longShort: number;
  longShortT: number;
  /** 多空为正的期数占比 */
  longShortWin: number;
  /** 每个分层点到下一期的换手近似（成分变更比例），无则 0 */
  avgTurnover: number;
}

/* ------------------------------ 基础统计 ------------------------------ */

/** 平均秩（并列取平均），返回 1..n */
export function averageRank(values: number[]): number[] {
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j++;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k].i] = rank;
    i = j + 1;
  }
  return ranks;
}

export function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** 样本标准差（n-1） */
export function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / (values.length - 1));
}

export function spearman(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length < 3) return 0;
  const ra = averageRank(a);
  const rb = averageRank(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i++) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  if (da === 0 || db === 0) return 0;
  return num / Math.sqrt(da * db);
}

/**
 * Newey-West(HAC) 标准误，Bartlett 核。
 * lag=0 时退化为朴素标准误。
 */
export function neweyWestSE(series: number[], lag = 0): number {
  const n = series.length;
  if (n < 2) return 0;
  const m = mean(series);
  const dev = series.map((x) => x - m);
  let gamma0 = dev.reduce((a, b) => a + b * b, 0) / n;
  let acc = gamma0;
  const L = Math.min(lag, n - 1);
  for (let l = 1; l <= L; l++) {
    let g = 0;
    for (let t = l; t < n; t++) g += dev[t] * dev[t - l];
    g /= n;
    acc += 2 * (1 - l / (L + 1)) * g;
  }
  if (acc <= 0) acc = gamma0;
  return Math.sqrt(acc / n);
}

export function summarize(series: number[], lag = 0): SeriesStats {
  const n = series.length;
  if (!n) return { n: 0, mean: 0, std: 0, t: 0, nwT: 0, icir: 0, positive: 0 };
  const m = mean(series);
  const sd = stdev(series);
  // 朴素 t 用总体方差（1/n）而非样本方差，保证 lag=0 时与 Newey-West 严格一致
  const popVar = series.reduce((a, b) => a + (b - m) ** 2, 0) / n;
  const se = Math.sqrt(popVar / n);
  const nw = neweyWestSE(series, lag);
  return {
    n,
    mean: m,
    std: sd,
    t: se > 0 ? m / se : 0,
    nwT: nw > 0 ? m / nw : 0,
    icir: sd > 0 ? m / sd : 0,
    positive: series.filter((v) => v > 0).length / n,
  };
}

/* ------------------------------ 截面计算 ------------------------------ */

/** 按日期分组，组内保持原始顺序 */
export function groupByDate(obs: PanelObservation[]): Map<string, PanelObservation[]> {
  const map = new Map<string, PanelObservation[]>();
  for (const o of obs) {
    const list = map.get(o.date);
    if (list) list.push(o);
    else map.set(o.date, [o]);
  }
  return map;
}

/** 日频截面 RankIC（Spearman） */
export function crossSectionIC(obs: PanelObservation[], minNames = 8): IcPoint[] {
  const out: IcPoint[] = [];
  for (const [date, rows] of groupByDate(obs)) {
    if (rows.length < minNames) continue;
    const ic = spearman(
      rows.map((r) => r.score),
      rows.map((r) => r.forward),
    );
    out.push({ date, ic, n: rows.length });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * 按分数分组的等权收益。
 * 分组用平均秩切分，避免并列分数在边界抖动。
 */
export function quantileLayers(obs: PanelObservation[], groups = 5, minNames = 10): LayerPoint[] {
  if (groups < 2) throw new Error('groups 至少为 2');
  const out: LayerPoint[] = [];
  for (const [date, rows] of groupByDate(obs)) {
    if (rows.length < Math.max(minNames, groups * 2)) continue;
    const ranks = averageRank(rows.map((r) => r.score));
    const buckets: number[][] = Array.from({ length: groups }, () => []);
    const counts = new Array<number>(groups).fill(0);
    rows.forEach((row, i) => {
      // rank 1..n → 0..groups-1
      const g = Math.min(groups - 1, Math.floor(((ranks[i] - 1) / rows.length) * groups));
      buckets[g].push(row.forward);
      counts[g] += 1;
    });
    out.push({ date, means: buckets.map((b) => (b.length ? mean(b) : 0)), counts });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** 分层统计：各组均值、多空、单调性、换手近似 */
export function layerStats(points: LayerPoint[], lag = 0): LayerStats {
  const groups = points[0]?.means.length ?? 0;
  if (!groups) {
    return { groups: 0, means: [], ts: [], monotonicity: 0, longShort: 0, longShortT: 0, longShortWin: 0, avgTurnover: 0 };
  }
  const perGroup: number[][] = Array.from({ length: groups }, () => []);
  const spreads: number[] = [];
  for (const p of points) {
    for (let g = 0; g < groups; g++) perGroup[g].push(p.means[g]);
    spreads.push(p.means[groups - 1] - p.means[0]);
  }
  const means = perGroup.map((values) => mean(values));
  const ts = perGroup.map((values) => summarize(values, lag).nwT);
  const monotonicity = spearman(
    means.map((_, i) => i + 1),
    means,
  );
  const ls = summarize(spreads, lag);
  return {
    groups,
    means,
    ts,
    monotonicity,
    longShort: ls.mean,
    longShortT: ls.nwT,
    longShortWin: ls.positive,
    avgTurnover: 0,
  };
}

/** 便捷入口：一次算出 IC 与分层，lag 默认取持有期的 1/4（重叠样本的经验值） */
export function runBacktest(obs: PanelObservation[], opts: { groups?: number; lag?: number; minNames?: number } = {}) {
  const groups = opts.groups ?? 5;
  const lag = opts.lag ?? 5;
  const minNames = opts.minNames ?? 10;
  const ic = crossSectionIC(obs, minNames);
  const layers = quantileLayers(obs, groups, minNames);
  return {
    version: BACKTEST_VERSION,
    icSeries: ic,
    ic: summarize(
      ic.map((p) => p.ic),
      lag,
    ),
    layers,
    layer: layerStats(layers, lag),
    dates: ic.length,
  };
}
