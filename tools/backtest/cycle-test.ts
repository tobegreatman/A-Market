/**
 * 周期定位的月度检验。
 *
 * 用真实宏观序列（东财 datacenter：PMI / CPI / PPI，2008-01 起）复现 cycle.ts 的
 * 轴坐标，再检验"象限 → 未来沪深300 收益"。
 *
 * 口径降级（如实标注）：
 * - 社融存量同比没有公开报表接口，增长轴只剩 PMI 单项（原模型 PMI 65% + 社融 35%）。
 * - 发布时滞：PMI 当月月末发布、CPI/PPI 次月 10 日左右发布；信号月 m 使用
 *   PMI[m] 与 CPI[m-1]、PPI[m-1]，避免前视。
 * - 226 个月里象限切换次数有限，检验只具备描述性功效，不构成显著性宣称。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { axisScore, cyclePhase, mean, neweyWestSE } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');

interface MacroRow {
  ym: string;
  pmi?: number;
  cpi?: number;
  ppi?: number;
}

function loadMacro(file: string, key: string, pick: (row: Record<string, unknown>) => number | undefined): Map<string, number> {
  const rows = (JSON.parse(readFileSync(join(DATA, file), 'utf8')) as { result?: { data?: Record<string, unknown>[] } }).result?.data ?? [];
  const out = new Map<string, number>();
  for (const r of rows) {
    const v = pick(r);
    const ym = String(r['REPORT_DATE'] ?? '').slice(0, 10).replace(/-/g, '').slice(0, 6);
    if (v !== undefined && Number.isFinite(v) && ym) out.set(ym, v);
  }
  console.log(`${key}: ${out.size} 个月, ${[...out.keys()][0]} ~ ${[...out.keys()].at(-1)}`);
  return out;
}

function main() {
  const pmi = loadMacro('macro-RPT_ECONOMY_PMI.json', 'PMI', (r) => Number(r['MAKE_INDEX']));
  const cpi = loadMacro('macro-RPT_ECONOMY_CPI.json', 'CPI', (r) => Number(r['NATIONAL_SAME']));
  const ppi = loadMacro('macro-RPT_ECONOMY_PPI.json', 'PPI', (r) => Number(r['BASE_SAME']));

  const hs300 = JSON.parse(readFileSync(join(ROOT, '.bt', 'hs300.json'), 'utf8')) as [string, number, number, number, number, number][];
  const closeByDate = new Map(hs300.map((d) => [d[0], d[2] as number]));
  const dates = [...closeByDate.keys()].sort();

  // 月末交易日索引
  const monthEnd = new Map<string, string>();
  for (const d of dates) {
    const ym = d.slice(0, 7).replace('-', '');
    monthEnd.set(ym, d); // 排序后后者覆盖前者 → 月末
  }

  // 信号月 m：PMI[m]（当月末发布）、CPI/PPI[m-1]（次月 10 日发布，即 m 月 10 日后可得 m-1 值）
  const shift = (m: string, k: number) => {
    const y = +m.slice(0, 4);
    const mo = +m.slice(4, 6) - 1 + k;
    const yy = y + Math.floor(mo / 12);
    const mm = (((mo % 12) + 12) % 12) + 1;
    return `${yy}${String(mm).padStart(2, '0')}`;
  };

  interface MonthPoint {
    ym: string;
    x: number;
    y: number;
    phase: string;
  }
  const points: MonthPoint[] = [];
  for (const [ym, date] of monthEnd) {
    const p = pmi.get(ym);
    const c = cpi.get(shift(ym, -1));
    const pp = ppi.get(shift(ym, -1));
    if (p === undefined || c === undefined || pp === undefined) continue;
    // 口径降级：增长轴 = PMI 单项；通胀轴 = CPI 60% + PPI 40%
    const y = axisScore(p, 50, 2);
    const x = 0.6 * axisScore(c, 1.5, 1.5) + 0.4 * axisScore(pp, 0, 3);
    points.push({ ym, x, y, phase: cyclePhase(x, y) });
  }
  console.log(`可算象限的月份：${points.length}`);

  // 未来收益：信号月 m 的月末收盘 → m+1 月初开始持有 h 个月（用月末收盘计价）
  const fwdOf = (ym: string, months: number): number | null => {
    const startD = monthEnd.get(shift(ym, 1)); // 下一个月末建仓
    const endD = monthEnd.get(shift(ym, 1 + months));
    if (!startD || !endD) return null;
    const s = closeByDate.get(startD);
    const e = closeByDate.get(endD);
    if (!s || !e) return null;
    return e / s - 1;
  };

  const PHASES = ['复苏', '过热', '滞胀', '衰退'];
  const report: Record<string, unknown> = { months: points.length, phases: {} };
  console.log(`\n象限分布: ${PHASES.map((p) => `${p} ${points.filter((x) => x.phase === p).length}`).join(' / ')}`);
  for (const h of [1, 3, 6]) {
    console.log(`\n=== 未来 ${h} 个月 ===`);
    const row: Record<string, unknown> = {};
    const all: number[] = [];
    for (const p of PHASES) {
      const arr = points
        .filter((x) => x.phase === p)
        .map((x) => fwdOf(x.ym, h))
        .filter((v): v is number => v !== null);
      if (!arr.length) continue;
      const m = mean(arr);
      const se = neweyWestSE(arr, h);
      row[p] = { mean: +m.toFixed(4), nwT: se > 0 ? +(m / se).toFixed(2) : 0, n: arr.length };
      console.log(`  ${p.padEnd(2)}  ${(m * 100).toFixed(2)}%  NWt ${row[p].nwT}  n=${arr.length}`);
    }
    // 全期持有基准
    for (const x of points) {
      const v = fwdOf(x.ym, h);
      if (v !== null) all.push(v);
    }
    row['全期持有'] = { mean: +mean(all).toFixed(4), n: all.length };
    console.log(`  全期持有 ${(mean(all) * 100).toFixed(2)}%`);
    (report.phases as Record<string, unknown>)[h] = row;
  }

  // 象限切换事件：切换后 h 月收益
  const switches: { ym: string; from: string; to: string }[] = [];
  for (let i = 1; i < points.length; i++) {
    if (points[i].phase !== points[i - 1].phase) {
      switches.push({ ym: points[i].ym, from: points[i - 1].phase, to: points[i].phase });
    }
  }
  report.switches = switches.length;
  console.log(`\n象限切换次数：${switches.length}`);
  const swStats: Record<string, unknown> = {};
  for (const to of PHASES) {
    const arr = switches
      .filter((s) => s.to === to)
      .map((s) => fwdOf(s.ym, 3))
      .filter((v): v is number => v !== null);
    if (arr.length < 3) continue;
    const m = mean(arr);
    const se = neweyWestSE(arr, 3);
    swStats[to] = { mean: +m.toFixed(4), nwT: se > 0 ? +(m / se).toFixed(2) : 0, n: arr.length };
    console.log(`  进入${to.padEnd(2)}后 3 月: ${(m * 100).toFixed(2)}%  NWt ${swStats[to].nwT}  n=${arr.length}`);
  }
  report.switchReturns = swStats;

  const out = join(DATA, 'cycle-macro.json');
  writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${out}`);
}

main();
