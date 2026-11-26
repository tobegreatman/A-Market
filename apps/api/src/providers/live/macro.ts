/**
 * 经济周期真实数据：
 * - PMI / CPI / PPI：东方财富数据中心（国家统计局月度数据）
 * - 社融存量同比：中国人民银行年度统计表（GB2312 页面）
 * - 风格矩阵：巨潮风格指数 20 个交易日相对中证全指的收益（腾讯行情）
 *
 * 周期坐标、信用 / 库存状态由真实序列派生；
 * 历史类比使用 PMI / CPI / PPI 全历史月度序列的标准化距离计算。
 */
import {
  buildCycleModel,
  indicatorStage,
  percentileRank,
  type CycleIndicator,
  type CyclePayload,
} from '@am/contracts';
import { TtlCache, requestJson, requestText, round } from './http';
import { getKline } from './tencent';

const EM_BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const CACHE_TTL_MS = 60 * 60_000;
const SERIES_WINDOW = 48;
const HISTORY_SIZE = 300;
const STYLE_WINDOW = 20;

interface MacroPoint {
  date: string;
  value: number;
}

interface EmRow {
  REPORT_DATE?: string;
  [key: string]: unknown;
}

interface EmResponse {
  result?: { data?: EmRow[] };
}

/* ------------------------------ 东方财富宏观 ------------------------------ */

async function fetchEastmoneySeries(reportName: string, field: string): Promise<MacroPoint[]> {
  const url =
    `${EM_BASE}?reportName=${reportName}` +
    `&columns=REPORT_DATE,${field}` +
    `&pageNumber=1&pageSize=${HISTORY_SIZE}` +
    '&sortColumns=REPORT_DATE&sortTypes=-1&source=WEB&client=WEB';
  const json = await requestJson<EmResponse>(url);
  const points: MacroPoint[] = [];
  for (const row of json.result?.data ?? []) {
    const date = String(row.REPORT_DATE ?? '').slice(0, 7);
    const value = Number(row[field]);
    if (!/^\d{4}-\d{2}$/.test(date) || !Number.isFinite(value)) continue;
    points.push({ date, value });
  }
  if (points.length < 2) throw new Error(`宏观序列为空：${reportName}.${field}`);
  return points.reverse();
}

/* -------------------------------- 央行社融 -------------------------------- */

function stripTags(input: string): string {
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAfreTable(html: string): MacroPoint[] {
  const year = Number(html.match(/社会融资规模存量统计表-(\d{4})年/)?.[1] ?? '');
  // 数据行以「AFRE(stock)」标识，避免误匹配标题行
  const row = html.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*?AFRE[\s\S]*?<\/tr>/i)?.[0];
  if (!row || !year) return [];

  const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => stripTags(match[1]));
  const points: MacroPoint[] = [];
  // cells[0] 是「社会融资规模存量 / AFRE(stock)」，其后按月成对出现：存量、同比
  for (let i = 1; i + 1 < cells.length; i += 2) {
    const raw = cells[i + 1].replace(/,/g, '');
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    const month = (i - 1) / 2 + 1;
    if (month > 12) continue;
    points.push({ date: `${year}-${String(month).padStart(2, '0')}`, value });
  }
  return points;
}

async function fetchAfreSeries(): Promise<MacroPoint[]> {
  const currentYear = new Date().getFullYear();
  let lastError: unknown;
  for (const year of [currentYear, currentYear - 1]) {
    try {
      const indexUrl = `https://www.pbc.gov.cn/diaochatongjisi/116219/116319/${year}ntjsj/shrzgm/index.html`;
      const indexHtml = await requestText(indexUrl, { timeout: 12_000 });
      const at = indexHtml.indexOf('社会融资规模存量统计表');
      if (at < 0) continue;
      const href = indexHtml.slice(at, at + 2_000).match(/href=['"]([^'"]+\.htm)['"]/i)?.[1];
      if (!href) continue;
      const url = href.startsWith('http') ? href : `https://www.pbc.gov.cn${href}`;
      const page = await requestText(url, { encoding: 'gbk', timeout: 15_000 });
      const points = parseAfreTable(page);
      if (points.length >= 3) return points;
      lastError = new Error(`表格解析结果不足（${points.length} 个月）`);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `社融存量同比获取失败${lastError instanceof Error ? `：${lastError.message}` : ''}`,
  );
}

/* -------------------------------- 风格矩阵 -------------------------------- */

const STYLE_INDICES = [
  { name: '大盘成长', symbol: 'sz399372' },
  { name: '大盘价值', symbol: 'sz399373' },
  { name: '小盘成长', symbol: 'sz399376' },
  { name: '小盘价值', symbol: 'sz399377' },
] as const;

const BENCHMARK = 'sh000985';
const BENCHMARK_NAME = '中证全指';

function windowReturn(bars: { close: number }[]): number | null {
  if (bars.length < 2) return null;
  const last = bars[bars.length - 1].close;
  const start = bars[Math.max(0, bars.length - STYLE_WINDOW - 1)].close;
  if (!last || !start) return null;
  return last / start - 1;
}

async function fetchStyleMatrix(): Promise<CyclePayload['styleMatrix']> {
  const [benchBars, ...styleBars] = await Promise.all([
    getKline(BENCHMARK, 30, ''),
    ...STYLE_INDICES.map((item) => getKline(item.symbol, 30, '')),
  ]);
  const bench = windowReturn(benchBars);
  if (bench === null) throw new Error(`${BENCHMARK_NAME}行情不足`);

  return STYLE_INDICES.map((item, index) => {
    const ret = windowReturn(styleBars[index]);
    if (ret === null) throw new Error(`${item.name}行情不足`);
    const value = round((ret - bench) * 100, 1);
    return {
      name: item.name,
      value,
      note: `${value >= 0 ? '相对走强' : '相对走弱'} · 20日`,
    };
  });
}

/** 行情不可用时的兜底：仅按当前象限做方向映射，不伪造涨跌幅 */
function phaseStyleMatrix(phase: string): CyclePayload['styleMatrix'] {
  const scores: Record<string, number> = {
    复苏: 1.2,
    过热: 0.6,
    滞胀: -1.2,
    衰退: -0.6,
  };
  const base = scores[phase] ?? 0;
  return [
    { name: '大盘成长', value: base, note: '象限映射 · 行情暂缺' },
    { name: '小盘成长', value: round(base * 1.2, 1), note: '象限映射 · 行情暂缺' },
    { name: '大盘价值', value: round(-base, 1), note: '象限映射 · 行情暂缺' },
    { name: '小盘价值', value: round(-base * 0.5, 1), note: '象限映射 · 行情暂缺' },
  ];
}

/* --------------------------------- 指标 ---------------------------------- */

function monthLabel(date: string): string {
  const month = Number(date.slice(5, 7));
  return `${month}月`;
}

function buildIndicator(
  key: string,
  name: string,
  unit: string,
  points: MacroPoint[],
): CycleIndicator {
  const latestPoint = points[points.length - 1];
  const prevPoint = points.length > 1 ? points[points.length - 2] : latestPoint;
  const latest = round(latestPoint.value, 1);
  const delta = round(latest - prevPoint.value, 1);
  const window = points.slice(-SERIES_WINDOW);

  let note: string;
  if (key === 'pmi') {
    note = `${monthLabel(latestPoint.date)} ${latest.toFixed(1)}，较上月${delta >= 0 ? '回升' : '回落'} ${Math.abs(delta).toFixed(1)} 个点，${latest >= 50 ? '位于荣枯线上方' : '位于荣枯线下方'}`;
  } else if (key === 'afre') {
    note = `存量同比 ${latest.toFixed(1)}%，较上月${delta >= 0 ? '回升' : '回落'} ${Math.abs(delta).toFixed(1)} 个百分点`;
  } else {
    note = `${monthLabel(latestPoint.date)}同比 ${latest.toFixed(1)}%，较上月${delta >= 0 ? '扩大' : '收窄'} ${Math.abs(delta).toFixed(1)} 个百分点`;
  }

  return {
    key,
    name,
    unit,
    latest,
    delta,
    percentile: percentileRank(
      points.map((point) => point.value),
      latest,
    ),
    stage: indicatorStage(key, latest, delta),
    note,
    dates: window.map((point) => point.date),
    series: window.map((point) => round(point.value, 1)),
  };
}

function buildCredit(indicators: CycleIndicator[]): CyclePayload['credit'] {
  const byKey = new Map(indicators.map((indicator) => [indicator.key, indicator]));
  const pmi = byKey.get('pmi');
  const cpi = byKey.get('cpi');
  const ppi = byKey.get('ppi');
  const afre = byKey.get('afre');

  const afreDelta = afre?.delta ?? 0;
  const pmiDelta = pmi?.delta ?? 0;
  const ppiDelta = ppi?.delta ?? 0;
  const cpiLatest = cpi?.latest ?? 1.5;
  const pmiLatest = pmi?.latest ?? 50;

  const stage =
    afreDelta > 0.05 ? '信用扩张' : afreDelta < -0.05 ? '信用收缩' : '信用平稳';

  let inventory = '供需平衡';
  if (pmiDelta > 0 && ppiDelta > 0) inventory = '主动补库';
  else if (pmiDelta > 0 && ppiDelta < 0) inventory = '被动去库';
  else if (pmiDelta < 0 && ppiDelta > 0) inventory = '被动补库';
  else if (pmiDelta < 0 && ppiDelta < 0) inventory = '主动去库';

  const liquidity = `${afreDelta > 0.05 ? '信用派生改善' : afreDelta < -0.05 ? '信用派生放缓' : '信用派生平稳'}${
    cpiLatest >= 2.5 ? ' · 通胀约束' : ''
  }`;

  let earnings = '盈利磨底';
  if (pmiLatest >= 50 && ppiDelta > 0) earnings = '盈利扩张';
  else if (pmiLatest >= 50) earnings = '盈利修复';
  else if (ppiDelta < 0) earnings = '盈利承压';

  return { stage, inventory, liquidity, earnings };
}

/* -------------------------------- 历史类比 -------------------------------- */

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function std(values: number[], avg: number): number {
  const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / values.length;
  return Math.sqrt(variance) || 1;
}

function buildAnalogs(
  pmi: MacroPoint[],
  cpi: MacroPoint[],
  ppi: MacroPoint[],
): CyclePayload['analogs'] {
  const cpiMap = new Map(cpi.map((point) => [point.date, point.value]));
  const ppiMap = new Map(ppi.map((point) => [point.date, point.value]));
  const common = pmi.filter((point) => cpiMap.has(point.date) && ppiMap.has(point.date));
  if (common.length < 36) return [];

  const rows = common.map((point) => ({
    date: point.date,
    pmi: point.value,
    cpi: cpiMap.get(point.date) ?? 0,
    ppi: ppiMap.get(point.date) ?? 0,
  }));

  const current = rows[rows.length - 1];
  const stats = (key: 'pmi' | 'cpi' | 'ppi') => {
    const values = rows.map((row) => row[key]);
    const avg = mean(values);
    return { avg, sd: std(values, avg) };
  };
  const pmiStat = stats('pmi');
  const cpiStat = stats('cpi');
  const ppiStat = stats('ppi');

  const distance = (row: (typeof rows)[number]): number => {
    const dPmi = (row.pmi - current.pmi) / pmiStat.sd;
    const dCpi = (row.cpi - current.cpi) / cpiStat.sd;
    const dPpi = (row.ppi - current.ppi) / ppiStat.sd;
    return Math.sqrt((dPmi ** 2 + dCpi ** 2 + dPpi ** 2) / 3);
  };

  // 排除最近 24 个月，并按时间间隔抽稀，避免选到相邻月份
  const candidates = rows.slice(0, -24);
  const picked: (typeof rows)[number][] = [];
  for (const row of [...candidates].sort((a, b) => distance(a) - distance(b))) {
    const tooClose = picked.some(
      (item) => Math.abs(Number(item.date.slice(0, 4)) - Number(row.date.slice(0, 4))) < 3,
    );
    if (tooClose) continue;
    picked.push(row);
    if (picked.length >= 3) break;
  }

  return picked.map((row) => ({
    period: row.date.replace('-', '.'),
    similarity: Math.round(Math.max(35, Math.min(95, 100 - distance(row) * 35))),
    note: `PMI ${row.pmi.toFixed(1)}、CPI ${row.cpi.toFixed(1)}%、PPI ${row.ppi.toFixed(1)}%`,
  }));
}

/* --------------------------------- 组装 ---------------------------------- */

const cache = new TtlCache();

async function loadCycle(): Promise<CyclePayload> {
  const [pmi, cpi, ppi, afre] = await Promise.all([
    fetchEastmoneySeries('RPT_ECONOMY_PMI', 'MAKE_INDEX'),
    fetchEastmoneySeries('RPT_ECONOMY_CPI', 'NATIONAL_SAME'),
    fetchEastmoneySeries('RPT_ECONOMY_PPI', 'BASE_SAME'),
    fetchAfreSeries(),
  ]);

  const indicators = [
    buildIndicator('pmi', '制造业 PMI', '', pmi),
    buildIndicator('cpi', 'CPI 同比', '%', cpi),
    buildIndicator('ppi', 'PPI 同比', '%', ppi),
    buildIndicator('afre', '社融存量同比', '%', afre),
  ];

  const built = buildCycleModel(indicators);
  const quadrants = [
    { id: 'recovery', name: '复苏', growth: '增长 ↑', inflation: '通胀 ↓', assets: ['权益', '可转债', '中长久期利率债'] },
    { id: 'overheat', name: '过热', growth: '增长 ↑', inflation: '通胀 ↑', assets: ['商品', '周期股', '短久期债'] },
    { id: 'stagflation', name: '滞胀', growth: '增长 ↓', inflation: '通胀 ↑', assets: ['现金', '黄金', '防御'] },
    { id: 'recession', name: '衰退', growth: '增长 ↓', inflation: '通胀 ↓', assets: ['长久期利率债', '高股息', '黄金'] },
  ].map((item) => ({ ...item, active: item.name === built.phase }));

  let styleMatrix: CyclePayload['styleMatrix'];
  let styleLive = true;
  try {
    styleMatrix = await fetchStyleMatrix();
  } catch {
    styleLive = false;
    styleMatrix = phaseStyleMatrix(built.phase);
  }

  const source: CyclePayload['source'] = {
    provider: '东方财富 · 央行 · 腾讯',
    mode: styleLive ? 'live' : 'mixed',
    asOf: new Date().toISOString(),
    note: `PMI/CPI/PPI 月度数据（东财）· 社融存量同比（央行）· 风格为巨潮指数 20 日相对${BENCHMARK_NAME}收益${
      styleLive ? '' : '（行情暂缺，已降级为象限映射）'
    }`,
  };

  return {
    clock: {
      phase: built.phase,
      x: built.x,
      y: built.y,
      note: built.note,
      next: built.next,
      quadrants,
      model: built.model,
    },
    indicators,
    styleMatrix,
    analogs: buildAnalogs(pmi, cpi, ppi),
    credit: buildCredit(indicators),
    source,
  };
}

export function getMacroCycle(): Promise<CyclePayload> {
  return cache.get('cycle', CACHE_TTL_MS, loadCycle);
}
