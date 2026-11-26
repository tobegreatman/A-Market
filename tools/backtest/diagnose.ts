/**
 * 诊断：结论稳健性检验。
 *
 * 1. 分年度 IC —— 看是不是靠某一年撑起来的
 * 2. 拥挤度与 20 日动量的截面相关性 —— 判断是否只是反转效应的伪装
 * 3. 正交化后 IC —— 剔除 mom20 后拥挤度是否还有独立信息
 * 4. 多头端超额 —— A 股没有板块做空工具，多空收益不可实现
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crossSectionIC, groupByDate, mean, spearman, summarize, type PanelObservation } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const KIND = process.argv[2] === 'concepts' ? 'concepts' : 'industries';

interface PanelRow {
  date: string;
  code: string;
  name: string;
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

function csPercentile(rows: PanelRow[], pick: (r: PanelRow) => number): Map<string, number> {
  const out = new Map<string, number>();
  for (const [date, list] of groupByDateRows(rows)) {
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

function groupByDateRows(rows: PanelRow[]): Map<string, PanelRow[]> {
  const m = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const l = m.get(r.date);
    if (l) l.push(r);
    else m.set(r.date, [r]);
  }
  return m;
}

/** 日内一元 OLS 残差：y 对 x 回归后的残差 */
function residualize(rows: PanelRow[], y: (r: PanelRow) => number, x: (r: PanelRow) => number) {
  const residual = new Map<string, number>();
  for (const [date, list] of groupByDateRows(rows)) {
    const xs = list.map(x);
    const ys = list.map(y);
    const mx = mean(xs);
    const my = mean(ys);
    let cov = 0;
    let varx = 0;
    for (let i = 0; i < xs.length; i++) {
      cov += (xs[i] - mx) * (ys[i] - my);
      varx += (xs[i] - mx) ** 2;
    }
    const beta = varx > 0 ? cov / varx : 0;
    list.forEach((r, i) => residual.set(`${date}|${r.code}`, ys[i] - (my + beta * (xs[i] - mx))));
  }
  return residual;
}

function main() {
  const panel = JSON.parse(readFileSync(join(DATA, `panel-${KIND}.json`), 'utf8')) as { rows: PanelRow[] };
  const rows = panel.rows;

  const pMom20 = csPercentile(rows, (r) => r.mom20);
  const pShare = csPercentile(rows, (r) => r.share);
  const pHeat = csPercentile(rows, (r) => r.heatPct);
  const crowdingOf = (r: PanelRow) => 0.5 * (pShare.get(`${r.date}|${r.code}`) ?? 50) + 0.5 * (pHeat.get(`${r.date}|${r.code}`) ?? 50);
  const mom20Of = (r: PanelRow) => pMom20.get(`${r.date}|${r.code}`) ?? 50;

  // 1. 拥挤度与 20 日动量的截面相关性
  const corrByDate = new Map<string, number>();
  for (const [date, list] of groupByDateRows(rows)) {
    corrByDate.set(
      date,
      spearman(
        list.map(crowdingOf),
        list.map(mom20Of),
      ),
    );
  }
  const corrStats = summarize([...corrByDate.values()], 5);

  // 2. 正交化残差
  const cresid = residualize(rows, crowdingOf, mom20Of);
  const mresid = residualize(rows, mom20Of, crowdingOf);

  const build = (scoreOf: (r: PanelRow) => number | undefined, h: 5 | 10 | 20): PanelObservation[] => {
    const field = `fwd${h}` as const;
    const obs: PanelObservation[] = [];
    for (const r of rows) {
      const fwd = r[field];
      const score = scoreOf(r);
      if (fwd === null || score === undefined || !Number.isFinite(score)) continue;
      obs.push({ date: r.date, asset: r.code, score, forward: fwd });
    }
    return obs;
  };

  const report: Record<string, unknown> = {
    kind: KIND,
    crowdingVsMom20Corr: { mean: corrStats.mean, sd: corrStats.std, nwT: corrStats.nwT },
    horizons: {},
  };

  for (const h of [5, 10, 20] as const) {
    const raw = crossSectionIC(build(crowdingOf, h), 40);
    const orth = crossSectionIC(
      build((r) => cresid.get(`${r.date}|${r.code}`), h),
      40,
    );
    const momOrth = crossSectionIC(
      build((r) => mresid.get(`${r.date}|${r.code}`), h),
      40,
    );
    const momRaw = crossSectionIC(build(mom20Of, h), 40);

    const stats = (s: typeof raw) => summarize(s.map((p) => p.ic), h);

    // 3. 分年度
    const byYear = (s: typeof raw) => {
      const b = new Map<string, number[]>();
      for (const p of s) {
        const y = p.date.slice(0, 4);
        const l = b.get(y);
        if (l) l.push(p.ic);
        else b.set(y, [p.ic]);
      }
      return Object.fromEntries([...b].map(([y, l]) => [y, +mean(l).toFixed(3)]));
    };

    // 4. 多头端：最低拥挤组与全市场均值的差
    const byDate = groupByDateRows(rows);
    const lowMinusAll: number[] = [];
    for (const [, list] of byDate) {
      const usable = list.filter((r) => r[`fwd${h}` as const] !== null);
      if (usable.length < 40) continue;
      const sorted = [...usable].sort((a, b) => crowdingOf(a) - crowdingOf(b));
      const n = Math.round(sorted.length * 0.2);
      const low = sorted.slice(0, n);
      const all = mean(usable.map((r) => r[`fwd${h}` as const] as number));
      lowMinusAll.push(mean(low.map((r) => r[`fwd${h}` as const] as number)) - all);
    }

    (report.horizons as Record<string, unknown>)[h] = {
      crowding: { mean: +stats(raw).mean.toFixed(4), nwT: +stats(raw).nwT.toFixed(2), byYear: byYear(raw) },
      crowdingResidual: { mean: +stats(orth).mean.toFixed(4), nwT: +stats(orth).nwT.toFixed(2), byYear: byYear(orth) },
      mom20: { mean: +stats(momRaw).mean.toFixed(4), nwT: +stats(momRaw).nwT.toFixed(2), byYear: byYear(momRaw) },
      mom20Residual: { mean: +stats(momOrth).mean.toFixed(4), nwT: +stats(momOrth).nwT.toFixed(2) },
      lowCrowdingExcess: { ...summarize(lowMinusAll, h), mean: +mean(lowMinusAll).toFixed(4) },
    };
  }

  const out = join(DATA, `diagnose-${KIND}.json`);
  writeFileSync(out, JSON.stringify(report, null, 1));

  console.log(`拥挤度 vs 20日动量 截面相关：均值 ${corrStats.mean.toFixed(2)} (NW t ${corrStats.nwT.toFixed(1)})`);
  for (const h of [5, 10, 20]) {
    const r = (report.horizons as Record<string, any>)[h];
    console.log(`\n=== 持有 ${h} 日 ===`);
    console.log(`  拥挤度      IC ${r.crowding.mean.toFixed(4)}  NWt ${r.crowding.nwT}`);
    console.log(`  拥挤度残差  IC ${r.crowdingResidual.mean.toFixed(4)}  NWt ${r.crowdingResidual.nwT}`);
    console.log(`  20日动量    IC ${r.mom20.mean.toFixed(4)}  NWt ${r.mom20.nwT}`);
    console.log(`  动量残差    IC ${r.mom20Residual.mean.toFixed(4)}  NWt ${r.mom20Residual.nwT}`);
    console.log(`  低拥挤组超额 ${(r.lowCrowdingExcess.mean * 100).toFixed(2)}%  NWt ${r.lowCrowdingExcess.nwT.toFixed(2)}`);
    console.log(`  分年拥挤度 ${JSON.stringify(r.crowding.byYear)}`);
    console.log(`  分年残差   ${JSON.stringify(r.crowdingResidual.byYear)}`);
  }
  console.log(`\n写入 ${out}`);
}

main();
