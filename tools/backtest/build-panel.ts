/**
 * 由同花顺板块日线构建回测面板。
 *
 * 严格性约定：
 * - 所有分项只用 t 日收盘及之前的数据；
 * - 未来收益从 t+1 收盘起算（信号 t 日收盘产生，次日收盘建仓），因此不存在前视；
 * - 缺失板块当日不参与截面，不做过填补。
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');

interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
}
interface Sector {
  code: string;
  name: string;
}
export interface PanelRow {
  date: string;
  code: string;
  name: string;
  close: number;
  amount: number;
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

const KIND = process.argv[2] === 'concepts' ? 'concepts' : 'industries';

function loadSectors(): Sector[] {
  const meta = JSON.parse(readFileSync(join(DATA, 'sectors.json'), 'utf8')) as Record<string, Sector[]>;
  return meta[KIND];
}

function loadBars(code: string): Bar[] {
  const files = readdirSync(join(DATA, 'kline')).filter((f) => f.startsWith(`${code}-`));
  const bars: Bar[] = [];
  for (const f of files) bars.push(...(JSON.parse(readFileSync(join(DATA, 'kline', f), 'utf8')) as Bar[]));
  return bars.sort((a, b) => (a.date < b.date ? -1 : 1));
}

function pctRank(sortedAsc: number[], value: number): number {
  // midrank 分位：小于记 1、等于记 0.5
  let below = 0;
  let equal = 0;
  for (const v of sortedAsc) {
    if (v < value) below++;
    else if (v === value) equal++;
  }
  return ((below + equal * 0.5) / sortedAsc.length) * 100;
}

function main() {
  const sectors = loadSectors();
  const series = new Map<string, Bar[]>();
  for (const s of sectors) {
    const bars = loadBars(s.code);
    if (bars.length > 240) series.set(s.code, bars);
  }

  // 以所有板块的日期并集为时间轴
  const dateSet = new Set<string>();
  for (const bars of series.values()) for (const b of bars) dateSet.add(b.date);
  const dates = [...dateSet].sort();

  // 每个板块建立 date -> index 映射
  const index = new Map<string, Map<string, number>>();
  for (const [code, bars] of series) index.set(code, new Map(bars.map((b, i) => [b.date, i])));

  const codeName = new Map(sectors.map((s) => [s.code, s.name]));
  const rows: PanelRow[] = [];

  for (const date of dates) {
    const today: { code: string; bar: Bar; i: number; bars: Bar[] }[] = [];
    for (const [code, bars] of series) {
      const i = index.get(code)!.get(date);
      if (i === undefined || i < 60) continue; // 需要 60 日历史算水位
      today.push({ code, bar: bars[i], i, bars });
    }
    if (today.length < 20) continue;

    const totalAmount = today.reduce((a, t) => a + t.bar.amount, 0);

    // 全市场收益：成交额加权，避免小板块等权放大噪声
    let marketRet = 0;
    if (totalAmount > 0) {
      for (const t of today) {
        const prev = t.bars[t.i - 1];
        if (prev.close > 0) marketRet += ((t.bar.close / prev.close - 1) * t.bar.amount) / totalAmount;
      }
    }

    for (const t of today) {
      const { bar, bars, i } = t;
      const prev = bars[i - 1];
      if (!prev || prev.close <= 0) continue;
      const ret = bar.close / prev.close - 1;

      const c5 = bars[i - 5];
      const c20 = bars[i - 20];
      const mom5 = c5 && c5.close > 0 ? bar.close / c5.close - 1 : 0;
      const mom20 = c20 && c20.close > 0 ? bar.close / c20.close - 1 : 0;

      const window60 = bars.slice(i - 59, i + 1).map((b) => b.amount);
      const heatPct = pctRank([...window60].sort((a, b) => a - b), bar.amount);

      const prev5 = bars.slice(i - 5, i).map((b) => b.amount);
      const ma5 = prev5.length ? prev5.reduce((a, b) => a + b, 0) / prev5.length : bar.amount;
      const amtRatio = ma5 > 0 ? bar.amount / ma5 : 1;

      const share = totalAmount > 0 ? (bar.amount / totalAmount) * 100 : 0;

      // 未来收益：t+1 收盘建仓
      const fwd = (h: number) => {
        const buy = bars[i + 1];
        const sell = bars[i + 1 + h];
        if (!buy || !sell || buy.close <= 0) return null;
        return sell.close / buy.close - 1;
      };

      rows.push({
        date,
        code: t.code,
        name: codeName.get(t.code) ?? t.code,
        close: bar.close,
        amount: bar.amount,
        ret,
        relRet: ret - marketRet,
        mom5,
        mom20,
        share,
        heatPct,
        amtRatio,
        fwd5: fwd(5),
        fwd10: fwd(10),
        fwd20: fwd(20),
      });
    }
  }

  mkdirSync(DATA, { recursive: true });
  const out = join(DATA, `panel-${KIND}.json`);
  writeFileSync(out, JSON.stringify({ kind: KIND, dates: dates.length, rows }));
  const usable = rows.filter((r) => r.fwd5 !== null).length;
  console.log(`${KIND}: ${rows.length} 观测, ${dates.length} 交易日, 有效 fwd5 ${usable}`);
  console.log(`输出 ${out}`);
}

main();
