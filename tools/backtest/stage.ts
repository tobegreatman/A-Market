/**
 * 阶段（stage）分组检验：主线模型的"萌芽 → 发酵 → 加速 → 分歧 → 退潮"叙事
 * 直接用 classifyStage 在板块截面上复现，看各阶段未来收益是否有可交易的顺序。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyStage, mean, stdev, neweyWestSE, type ThemeStage } from '@am/contracts';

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

/** 绝对锚点映射（与 mainline.ts 的 SCORE_ANCHORS 同口径） */
const anchor = (v: number, center: number, half: number) => Math.min(100, Math.max(0, 50 + ((v - center) / half) * 50));

function main() {
  const panel = JSON.parse(readFileSync(join(DATA, `panel-${KIND}.json`), 'utf8')) as { rows: PanelRow[] };
  const rows = panel.rows;

  // 复现页面口径的 strength / crowding
  const W = { rel: 0.375, amt: 0.3125, mom: 0.3125 };
  const strengthOf = (r: PanelRow) =>
    W.rel * anchor(r.relRet * 100, 0, 4) + W.amt * anchor(r.amtRatio, 1, 0.5) + W.mom * anchor(r.mom5 * 100, 0, 15);
  const crowdingOf = (r: PanelRow) => 0.5 * Math.min(100, (r.share / 5) * 100) + 0.5 * r.heatPct;

  // 阶段分组的期间收益：按 (h, stage) 累计
  const STAGES: ThemeStage[] = ['萌芽', '发酵', '加速', '分歧', '退潮'];
  const byStage = new Map<string, number[]>();
  const counts = new Map<string, number>();
  for (const s of STAGES) for (const h of [5, 10, 20]) byStage.set(`${s}|${h}`, []);
  for (const s of STAGES) counts.set(s, 0);

  // 相对基准：当日截面所有板块的等权 future 均值
  const byDate = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const l = byDate.get(r.date);
    if (l) l.push(r);
    else byDate.set(r.date, [r]);
  }

  for (const [, list] of byDate) {
    const usable = list.filter((r) => r.fwd5 !== null && r.fwd20 !== null);
    if (usable.length < 40) continue;
    const year = list[0].date.slice(0, 4);
    for (const r of usable) {
      const s = classifyStage(strengthOf(r), crowdingOf(r), r.mom5 * 100, r.mom20 * 100, {
        basis: 'real',
        historyDays: 20,
      }).stage;
      counts.set(s, (counts.get(s) ?? 0) + 1);
      for (const h of [5, 10, 20]) {
        const f = h === 5 ? r.fwd5 : h === 10 ? r.fwd10 : r.fwd20;
        if (f === null) continue;
        const avg = usable.reduce((a, x) => a + (x[`fwd${h}` as 'fwd5'] as number), 0) / usable.length;
        byStage.get(`${s}|${h}`)!.push(f - avg); // 超额
        const yk = `${s}|${h}|${year}`;
        if (!byStage.has(yk)) byStage.set(yk, []);
        byStage.get(yk)!.push(f - avg);
      }
    }
  }

  const report: Record<string, unknown> = { kind: KIND, sampleCounts: Object.fromEntries(counts), stages: {} };
  console.log(`样本分布: ${STAGES.map((s) => `${s} ${counts.get(s)}`).join(' / ')}`);
  for (const h of [5, 10, 20]) {
    console.log(`\n=== 持有 ${h} 日（相对截面均值的超额）===`);
    const row: Record<string, unknown> = {};
    for (const s of STAGES) {
      const arr = byStage.get(`${s}|${h}`)!;
      if (!arr.length) continue;
      const m = mean(arr);
      const se = neweyWestSE(arr, h);
      row[s] = { mean: +m.toFixed(4), nwT: se > 0 ? +(m / se).toFixed(2) : 0, n: arr.length };
      console.log(`  ${s.padEnd(2)}  ${(m * 100).toFixed(2)}%  NWt ${row[s].nwT}`);
    }
    (report.stages as Record<string, unknown>)[h] = row;
  }

  // 分年稳定性：退潮与加速两个关键阶段
  const years = [...new Set(rows.map((r) => r.date.slice(0, 4)))].sort();
  const byYearOut: Record<string, unknown> = {};
  for (const y of years) {
    const yRow: Record<string, unknown> = {};
    for (const s of ['加速', '退潮']) {
      for (const h of [5, 20]) {
        const arr = byStage.get(`${s}|${h}|${y}`);
        if (arr && arr.length >= 20) yRow[`${s}-${h}`] = `${(mean(arr) * 100).toFixed(2)}%`;
      }
    }
    byYearOut[y] = yRow;
  }
  console.log('\n分年超额（加速/退潮）：');
  for (const [y, v] of Object.entries(byYearOut)) console.log(`  ${y}: ${JSON.stringify(v)}`);
  (report as Record<string, unknown>).byYear = byYearOut;

  const out = join(DATA, `stage-${KIND}.json`);
  writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`\n写入 ${out}`);
}

main();
