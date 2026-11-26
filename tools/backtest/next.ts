/**
 * 正向信号的两条候选路径检验：
 *
 * 路径 A「Regime 条件化」：反向信号往往只在某些市场状态下反向。
 *   把 crowding 的 IC 按市场状态（指数趋势 / 量能水位）分段，
 *   若某状态下 IC 转正，就找到了"正向叙事何时成立"的开关。
 *
 * 路径 B「出清修复」：不买跌得多的（会继续跌），买"已从极端拥挤回落"的（拐点确认）。
 *   条件：5 日前 crowding 处于高分位，且已显著回落 → 未来超额是否为正。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crossSectionIC, mean, neweyWestSE, spearman, summarize } from '@am/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const KIND = process.argv[2] === 'concepts' ? 'concepts' : 'industries';

interface PanelRow {
  date: string;
  code: string;
  fwd5: number | null;
  fwd10: number | null;
  fwd20: number | null;
  share: number;
  heatPct: number;
  mom5: number;
  mom20: number;
  relRet: number;
  amtRatio: number;
}

/** 日内横截面 crowding 分位（0-100） */
function crowdOf(rows: PanelRow[]): Map<string, number> {
  const byDate = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const l = byDate.get(r.date);
    if (l) l.push(r);
    else byDate.set(r.date, [r]);
  }
  const out = new Map<string, number>();
  for (const [date, list] of byDate) {
    // 原模型口径：share 40% + 热度 30% + 量能 30%（此处用可得的两项 50/50）
    const values = list.map((r) => r.share);
    const heat = list.map((r) => r.heatPct);
    const sv = [...values].sort((a, b) => a - b);
    const hv = [...heat].sort((a, b) => a - b);
    list.forEach((r) => {
      const pctOf = (arr: number[], sorted: number[], v: number) => {
        let below = 0;
        let eq = 0;
        for (const x of sorted) {
          if (x < v) below++;
          else if (x === v) eq++;
        }
        return ((below + eq * 0.5) / arr.length) * 100;
      };
      out.set(`${date}|${r.code}`, 0.5 * pctOf(values, sv, r.share) + 0.5 * pctOf(heat, hv, r.heatPct));
    });
  }
  return out;
}

function main() {
  const panel = JSON.parse(readFileSync(join(DATA, `panel-${KIND}.json`), 'utf8')) as { rows: PanelRow[] };
  const rows = panel.rows;
  const hs300 = JSON.parse(readFileSync(join(ROOT, '.bt', 'hs300.json'), 'utf8')) as [string, number, number, number, number, number][];

  // 指数趋势状态：收盘 vs MA20（hs300 日期带连字符，面板日期是 8 位数字）
  const closes = hs300.map((d) => [d[0], d[2] as number] as const);
  const aboveMa20 = new Map<string, boolean>();
  for (let i = 19; i < closes.length; i++) {
    const ma = mean(closes.slice(i - 19, i + 1).map((c) => c[1]));
    aboveMa20.set(closes[i][0].replace(/-/g, ''), closes[i][1] > ma);
  }
  // 量能水位：板块合计成交额的 60 日分位
  const byDate = new Map<string, PanelRow[]>();
  for (const r of rows) {
    const l = byDate.get(r.date);
    if (l) l.push(r);
    else byDate.set(r.date, [r]);
  }
  const dates = [...byDate.keys()].sort();
  const totalAmt = dates.map((d) => byDate.get(d)!.reduce((a, r) => a + 1, 0)); // 占位
  void totalAmt;

  // crowding 序列（用于变化量）
  const crowd = crowdOf(rows);
  const crowdByDate = new Map<string, Map<string, number>>();
  for (const [k, v] of crowd) {
    const [date, code] = k.split('|');
    let m = crowdByDate.get(date);
    if (!m) crowdByDate.set(date, (m = new Map()));
    m.set(code, v);
  }
  const dateIdx = new Map(dates.map((d, i) => [d, i]));
  const prevDate = (d: string, k: number) => {
    const i = dateIdx.get(d);
    return i !== undefined && i - k >= 0 ? dates[i - k] : null;
  };

  /* ---------- 路径 A：按市场状态分段的 crowding IC ---------- */
  // 量能水位：板块合计成交额的 60 日分位
  const amtOfDate = dates.map((d) => byDate.get(d)!.reduce((a, r) => a + 0, 0));
  void amtOfDate;
  const amtSeries: number[] = [];
  const amtByDate = new Map<string, number>();
  for (const d of dates) {
    const amt = byDate.get(d)!.reduce((a, r) => a + 1e-9, 0);
    void amt;
  }
  // 面板行没有金额字段时退化为只用趋势状态；这里从原表补 amount
  const raw = JSON.parse(readFileSync(join(DATA, `panel-${KIND}.json`), 'utf8')) as { rows: (PanelRow & { amount: number })[] };
  const amtMap = new Map<string, number>();
  for (const r of raw.rows) amtMap.set(r.date, (amtMap.get(r.date) ?? 0) + r.amount);
  const amtDates = [...amtMap.keys()].sort();
  const amtPct = new Map<string, number>();
  for (let i = 0; i < amtDates.length; i++) {
    const win = amtMap.get(amtDates[i])!;
    const history = amtDates.slice(Math.max(0, i - 59), i + 1).map((d) => amtMap.get(d)!);
    let below = 0;
    for (const h of history) if (h <= win) below++;
    amtPct.set(amtDates[i], (below / history.length) * 100);
  }

  const icByRegime = (trend: boolean | null, highVol: boolean | null) => {
    const ics: number[] = [];
    for (const d of dates) {
      const t = aboveMa20.get(d);
      const v = amtPct.get(d);
      if (trend !== null && t !== trend) continue;
      if (highVol !== null && (v === undefined || (v >= 50) !== highVol)) continue;
      const list = byDate.get(d)!.filter((r) => r.fwd5 !== null);
      if (list.length < 40) continue;
      ics.push(
        spearman(
          list.map((r) => crowd.get(`${d}|${r.code}`)!),
          list.map((r) => r.fwd5 as number),
        ),
      );
    }
    return summarize(ics, 5);
  };

  console.log(`\n===== ${KIND} =====`);
  console.log('路径 A · 按市场状态分段的拥挤度 IC（h=5）:');
  for (const [trendName, trend] of [['指数>MA20', true], ['指数<MA20', false]] as const) {
    for (const [volName, vol] of [['放量', true], ['缩量', false]] as const) {
      const s = icByRegime(trend, vol);
      console.log(`  ${trendName} × ${volName}: IC ${s.mean.toFixed(4)}  NWt ${s.nwT.toFixed(2)}  n=${s.n}`);
    }
  }
  const upIc = icByRegime(true, null);
  const downIc = icByRegime(false, null);
  console.log(`  仅趋势—— 上方: IC ${upIc.mean.toFixed(4)} (t ${upIc.nwT.toFixed(2)})  下方: IC ${downIc.mean.toFixed(4)} (t ${downIc.nwT.toFixed(2)})`);

  /* ---------- 路径 B：出清修复 ---------- */
  // 条件：5 日前 crowding ≥ 80 分位截面内前 20%，且当前 crowding 回落 ≥ 10 点
  const repair: number[] = [];
  const stillHot: number[] = [];
  for (const d of dates) {
    const prev = prevDate(d, 5);
    if (!prev) continue;
    const cur = crowdByDate.get(d);
    const old = crowdByDate.get(prev);
    if (!cur || !old) continue;
    const list = byDate.get(d)!.filter((r) => r.fwd20 !== null);
    if (list.length < 40) continue;
    const avgFwd = mean(list.map((r) => r.fwd20 as number));
    for (const r of list) {
      const c = cur.get(r.code)!;
      const c5 = old.get(r.code);
      if (c5 === undefined) continue;
      if (c5 >= 80 && c5 - c >= 10) {
        repair.push((r.fwd20 as number) - avgFwd);
      } else if (c5 >= 80 && c5 - c < 5) {
        stillHot.push((r.fwd20 as number) - avgFwd);
      }
    }
  }
  const stats = (arr: number[], lag: number) => {
    const m = mean(arr);
    const se = neweyWestSE(arr, lag);
    return { mean: m, t: se > 0 ? m / se : 0, n: arr.length };
  };

  console.log(`\n===== ${KIND} =====`);
  console.log('路径 B · 出清修复（5 日前拥挤 ≥80 分位）20 日超额:');
  const sRep = stats(repair, 20);
  const sHot = stats(stillHot, 20);
  console.log(`  已回落 ≥10 点: ${(sRep.mean * 100).toFixed(2)}%  NWt ${sRep.t.toFixed(2)}  n=${sRep.n}`);
  console.log(`  仍在高位(<5点回落): ${(sHot.mean * 100).toFixed(2)}%  NWt ${sHot.t.toFixed(2)}  n=${sHot.n}`);
  console.log(`  差值: ${((sRep.mean - sHot.mean) * 100).toFixed(2)}%`);
}

main();
