/**
 * 主线 strength / crowding 的截面预测力检验。
 *
 * 两种口径：
 * - abs：绝对锚点映射（复刻 mainline.ts 的口径，分项先映射 0-100 再合成）
 * - cs ：日内横截面分位（消除板块波动率差异带来的水平偏置）
 *
 * 基线：纯 5 日动量。若 strength 打不过单因子，复杂模型就没有增量价值。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBacktest, type PanelObservation } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const KIND = process.argv[2] === 'concepts' ? 'concepts' : 'industries';

interface PanelRow {
  date: string;
  code: string;
  name: string;
  ret: number;
  relRet: number;
  mom5: number;
  mom20: number;
  share: number;
  heatPct: number;
  amtRatio: number;
  fwd5: number | null;
  fwd10: number | null;
  fwd20: number | null;
}
type Horizon = 5 | 10 | 20;

const HORIZONS: Horizon[] = [5, 10, 20];
const GROUPS = 5;

const clamp = (v: number, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, v));
/** 绝对锚点：center 映射到 50，center±half 映射到 0/100 */
const anchor = (v: number, center: number, half: number) => clamp(50 + ((v - center) / half) * 50);

/** 日内横截面分位（midrank） */
function crossSectionPercentile(rows: PanelRow[], pick: (r: PanelRow) => number): Map<string, number> {
  const byDate = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const list = byDate.get(r.date);
    if (list) list.push(r);
    else byDate.set(r.date, [r]);
  }
  const out = new Map<string, number>();
  for (const [date, list] of byDate) {
    const values = list.map(pick);
    const sorted = [...values].sort((a, b) => a - b);
    list.forEach((r, i) => {
      let below = 0;
      let equal = 0;
      const v = values[i];
      for (const x of sorted) {
        if (x < v) below++;
        else if (x === v) equal++;
      }
      out.set(`${date}|${r.code}`, ((below + equal * 0.5) / sorted.length) * 100);
    });
  }
  return out;
}

function main() {
  const panel = JSON.parse(readFileSync(join(DATA, `panel-${KIND}.json`), 'utf8')) as {
    kind: string;
    dates: number;
    rows: PanelRow[];
  };
  const rows = panel.rows;

  // 口径 abs：复刻 mainline.ts 的锚点
  const absScore = {
    relRet: (r: PanelRow) => anchor(r.relRet * 100, 0, 4),
    amtRatio: (r: PanelRow) => anchor(r.amtRatio, 1, 0.5),
    mom5: (r: PanelRow) => anchor(r.mom5 * 100, 0, 15),
    share: (r: PanelRow) => clamp((r.share / 5) * 100),
    heatPct: (r: PanelRow) => r.heatPct,
  };

  // 口径 cs：每日截面分位
  const csp = {
    relRet: crossSectionPercentile(rows, (r) => r.relRet),
    amtRatio: crossSectionPercentile(rows, (r) => r.amtRatio),
    mom5: crossSectionPercentile(rows, (r) => r.mom5),
    share: crossSectionPercentile(rows, (r) => r.share),
    heatPct: crossSectionPercentile(rows, (r) => r.heatPct),
    mom20: crossSectionPercentile(rows, (r) => r.mom20),
  };
  const csScore = {
    relRet: (r: PanelRow) => csp.relRet.get(`${r.date}|${r.code}`) ?? 50,
    amtRatio: (r: PanelRow) => csp.amtRatio.get(`${r.date}|${r.code}`) ?? 50,
    mom5: (r: PanelRow) => csp.mom5.get(`${r.date}|${r.code}`) ?? 50,
    share: (r: PanelRow) => csp.share.get(`${r.date}|${r.code}`) ?? 50,
    heatPct: (r: PanelRow) => csp.heatPct.get(`${r.date}|${r.code}`) ?? 50,
    mom20: (r: PanelRow) => csp.mom20.get(`${r.date}|${r.code}`) ?? 50,
  };

  // strength 剔除「涨停扩散」后按剩余权重归一（30/80, 25/80, 25/80）
  const W = { rel: 0.375, amt: 0.3125, mom: 0.3125 };
  const strengthAbs = (r: PanelRow) =>
    W.rel * absScore.relRet(r) + W.amt * absScore.amtRatio(r) + W.mom * absScore.mom5(r);
  const strengthCs = (r: PanelRow) =>
    W.rel * csScore.relRet(r) + W.amt * csScore.amtRatio(r) + W.mom * csScore.mom5(r);
  const crowdingAbs = (r: PanelRow) => 0.5 * absScore.share(r) + 0.5 * absScore.heatPct(r);
  const crowdingCs = (r: PanelRow) => 0.5 * csScore.share(r) + 0.5 * csScore.heatPct(r);

  // 预计算每个板块的分数时间序列，用于取变化量
  const byCode = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const list = byCode.get(r.code);
    if (list) list.push(r);
    else byCode.set(r.code, [r]);
  }
  const deltaOf = (value: (r: PanelRow) => number, lag: number) => {
    const out = new Map<string, number>();
    for (const [code, list] of byCode) {
      for (let i = lag; i < list.length; i++) {
        out.set(`${list[i].date}|${code}`, value(list[i]) - value(list[i - lag]));
      }
    }
    return out;
  };
  const dStrength = deltaOf(strengthCs, 5);
  const dCrowding = deltaOf(crowdingCs, 5);

  // 剔除市场 beta：每个交易日减去截面等权均值，得到"选板块"的纯超额
  const excessOf = (h: Horizon) => {
    const field = `fwd${h}` as const;
    const out = new Map<string, number>();
    const byDate = new Map<string, PanelRow[]>();
    for (const r of rows) {
      if (r[field] === null) continue;
      const list = byDate.get(r.date);
      if (list) list.push(r);
      else byDate.set(r.date, [r]);
    }
    for (const [date, list] of byDate) {
      const avg = list.reduce((a, r) => a + (r[field] as number), 0) / list.length;
      for (const r of list) out.set(`${date}|${r.code}`, (r[field] as number) - avg);
    }
    return out;
  };
  const excess = { 5: excessOf(5), 10: excessOf(10), 20: excessOf(20) };

  const signals: Record<string, { label: string; f: (r: PanelRow) => number }> = {
    'strength-abs': { label: '主线强度(绝对锚点)', f: strengthAbs },
    'strength-cs': { label: '主线强度(截面分位)', f: strengthCs },
    'crowding-cs': { label: '主线拥挤度(截面分位)', f: crowdingCs },
    'dstrength-5': { label: '强度5日变化', f: (r) => dStrength.get(`${r.date}|${r.code}`) ?? 0 },
    'dcrowding-5': { label: '拥挤度5日变化', f: (r) => dCrowding.get(`${r.date}|${r.code}`) ?? 0 },
    'base-mom5': { label: '基线:5日动量(分位)', f: (r) => csScore.mom5(r) },
    'base-mom20': { label: '基线:20日动量(分位)', f: (r) => csScore.mom20(r) },
  };

  interface ResultRow {
    signal: string;
    label: string;
    target: 'abs' | 'excess';
    horizon: Horizon;
    icMean: number;
    nwT: number;
    icir: number;
    positive: number;
    layerMeans: number[];
    monotonicity: number;
    longShort: number;
    longShortT: number;
    longShortWin: number;
    days: number;
    byYear: Record<string, number>;
  }
  const results: ResultRow[] = [];

  for (const target of ['abs', 'excess'] as const) {
    for (const [key, sig] of Object.entries(signals)) {
      for (const h of HORIZONS) {
        const field = `fwd${h}` as const;
        const obs: PanelObservation[] = [];
        for (const r of rows) {
          const forward = target === 'abs' ? r[field] : (excess[h].get(`${r.date}|${r.code}`) ?? null);
          if (forward === null) continue;
          const score = sig.f(r);
          if (!Number.isFinite(score)) continue;
          obs.push({ date: r.date, asset: r.code, score, forward });
        }
        const res = runBacktest(obs, { groups: GROUPS, lag: h, minNames: 40 });
        const byYear: Record<string, number> = {};
        const buckets = new Map<string, number[]>();
        for (const p of res.icSeries) {
          const year = p.date.slice(0, 4);
          const list = buckets.get(year);
          if (list) list.push(p.ic);
          else buckets.set(year, [p.ic]);
        }
        for (const [year, list] of buckets) byYear[year] = list.reduce((a, b) => a + b, 0) / list.length;

        results.push({
          signal: key,
          label: sig.label,
          target,
          horizon: h,
          icMean: res.ic.mean,
          nwT: res.ic.nwT,
          icir: res.ic.icir,
          positive: res.ic.positive,
          layerMeans: res.layer.means,
          monotonicity: res.layer.monotonicity,
          longShort: res.layer.longShort,
          longShortT: res.layer.longShortT,
          longShortWin: res.layer.longShortWin,
          days: res.dates,
          byYear,
        });
      }
    }
  }

  const out = join(DATA, `result-${KIND}.json`);
  writeFileSync(out, JSON.stringify({ kind: KIND, observations: rows.length, results }, null, 1));

  const pct = (v: number, d = 2) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;
  for (const target of ['abs', 'excess'] as const) {
    console.log(`\n########## 目标：${target === 'abs' ? '绝对收益' : '剔除市场 beta 的超额收益'} ##########`);
    for (const r of results.filter((x) => x.target === target)) {
      const layers = r.layerMeans.map((v) => pct(v, 2)).join(' ');
      console.log(
        `${r.label.padEnd(20)} h=${String(r.horizon).padStart(2)} | IC ${r.icMean.toFixed(3).padStart(7)} NWt ${r.nwT
          .toFixed(2)
          .padStart(6)} ICIR ${r.icir.toFixed(2).padStart(5)} | 多空 ${pct(r.longShort).padStart(7)} t ${r.longShortT
          .toFixed(2)
          .padStart(6)} | 单调 ${r.monotonicity.toFixed(2).padStart(5)} | 分层 ${layers}`,
      );
    }
  }
  console.log(`\n结果已写入 ${out}`);
}

main();
