import { mapLimit, requestJson, requestText } from './http';

/**
 * 新浪财经 + 东方财富涨停池适配。
 * - 新浪：全市场快照、行业/概念快照、板块资金流、板块资金历史、板块成分
 * - 东财 push2ex：涨停池 / 炸板池（含连板数，push2 主站不通但该域名可用）
 */

export interface SinaStock {
  symbol: string;
  code: string;
  name: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  /** 成交额，元 */
  amount: number;
  pe: number;
  pb: number;
  /** 总市值，万元 */
  marketCapWan: number;
  /** 流通市值，万元 */
  floatCapWan: number;
  turnoverRate: number;
}

export interface SinaSectorQuote {
  code: string;
  name: string;
  count: number;
  avgPrice: number;
  changePct: number;
  volume: number;
  /** 成交额，元 */
  amount: number;
  leaderSymbol: string;
  leaderPct: number;
  leaderName: string;
}

export interface SinaSectorFlow {
  code: string;
  name: string;
  changePct: number;
  /** 成交额，元 */
  amount: number;
  /** 净流入，元（新浪全单口径：inamount − outamount） */
  netAmount: number;
  ratio: number;
  leaderName: string;
  leaderSymbol: string;
  leaderPct: number;
}

export interface SectorHistoryDay {
  date: string;
  avgPrice: number;
  changePct: number;
  /** 成交额，元（优先用 netamount/ratioamount 反推，比率缺失时按成交量 × 均价估算） */
  amount: number;
  /** 全单净流入，元（inamount − outamount） */
  netAmount: number;
}

export interface LimitPoolStock {
  code: string;
  name: string;
  price: number;
  changePct: number;
  /** 成交额，元 */
  amount: number;
  /** 流通市值，元 */
  floatCap: number;
  turnoverRate: number;
  /** 连板数，1 为首板 */
  boards: number;
  /** 炸板次数 */
  brokenTimes: number;
  industry: string;
}

export interface LimitPool {
  total: number;
  date: string;
  stocks: LimitPoolStock[];
}

const SINA_REFERER = 'https://finance.sina.com.cn';
const SINA_API = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php';

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseSinaRows(text: string): Record<string, string>[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed === 'null') return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const match = trimmed.match(/\[[\s\S]*\]/);
    if (!match) return [];
    try {
      const parsed = JSON.parse(match[0]);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
}

function mapStock(row: Record<string, string>): SinaStock {
  return {
    symbol: row.symbol ?? '',
    code: row.code ?? '',
    name: row.name ?? '',
    price: toNumber(row.trade),
    prevClose: toNumber(row.settlement),
    change: toNumber(row.pricechange),
    changePct: toNumber(row.changepercent),
    open: toNumber(row.open),
    high: toNumber(row.high),
    low: toNumber(row.low),
    volume: toNumber(row.volume),
    amount: toNumber(row.amount),
    pe: toNumber(row.per),
    pb: toNumber(row.pb),
    marketCapWan: toNumber(row.mktcap),
    floatCapWan: toNumber(row.nmc),
    turnoverRate: toNumber(row.turnoverratio),
  };
}

const PAGE_SIZE = 100;

export async function getAllStocks(): Promise<SinaStock[]> {
  let total = 0;
  try {
    const countText = await requestText(`${SINA_API}/Market_Center.getHQNodeStockCount?node=hs_a`, {
      encoding: 'gbk',
      referer: SINA_REFERER,
    });
    total = toNumber(countText.replace(/[^\d]/g, ''));
  } catch {
    total = 0;
  }

  const pageUrl = (page: number) =>
    `${SINA_API}/Market_Center.getHQNodeData?page=${page}&num=${PAGE_SIZE}&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page`;

  const pages: number[] = [];
  if (total > 0) {
    for (let page = 1; page <= Math.ceil(total / PAGE_SIZE); page += 1) pages.push(page);
  } else {
    pages.push(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
  }

  const batches = await mapLimit(pages, 6, async (page) => {
    const text = await requestText(pageUrl(page), { encoding: 'gbk', referer: SINA_REFERER, retries: 2 });
    return parseSinaRows(text).map(mapStock);
  });

  const stocks = batches.flat().filter((row) => row.code);
  if (stocks.length === 0) throw new Error('新浪全市场快照为空');

  // 兜底：接口返回总数时若明显不足，继续翻页补齐
  if (total > 0 && stocks.length < total * 0.8) {
    const extra = await mapLimit(pages.slice(-3).map((p) => p + 1), 3, async (page) => {
      const text = await requestText(pageUrl(page), { encoding: 'gbk', referer: SINA_REFERER, retries: 2 });
      return parseSinaRows(text).map(mapStock);
    });
    for (const rows of extra) {
      for (const row of rows) if (row.code) stocks.push(row);
    }
  }

  return stocks;
}

interface SectorCsvRow {
  code: string;
  name: string;
  fields: string[];
}

function parseSectorList(text: string): SectorCsvRow[] {
  const rows: SectorCsvRow[] = [];
  const pattern = /"([^"]+)"\s*:\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const code = match[1];
    const fields = match[2].split(',');
    if (fields.length < 10 || !fields[1]) continue;
    if (!code.startsWith('new_') && !code.startsWith('gn_')) continue;
    rows.push({ code, name: fields[1], fields });
  }
  return rows;
}

export async function getSectorQuotes(kind: 'industry' | 'concept'): Promise<SinaSectorQuote[]> {
  const url =
    kind === 'industry'
      ? 'https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php'
      : 'https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class';
  const text = await requestText(url, { encoding: 'gbk', referer: SINA_REFERER });
  const rows = parseSectorList(text);

  return rows.map(({ code, name, fields }) => ({
    code,
    name,
    count: toNumber(fields[2]),
    avgPrice: toNumber(fields[3]),
    changePct: toNumber(fields[5]),
    volume: toNumber(fields[6]),
    amount: toNumber(fields[7]),
    leaderSymbol: fields[8] ?? '',
    leaderPct: toNumber(fields[9]),
    leaderName: fields[12] ?? '',
  }));
}

export async function getSectorFlows(kind: 'industry' | 'concept'): Promise<SinaSectorFlow[]> {
  const fenlei = kind === 'industry' ? '0' : '1';
  const rows: Record<string, string>[] = [];

  for (let page = 1; page <= 3; page += 1) {
    const url =
      `${SINA_API}/MoneyFlow.ssl_bkzj_bk?page=${page}&num=100&sort=netamount&asc=0` +
      `&fenlei=${fenlei}&_s_r_a=page`;
    const text = await requestText(url, { encoding: 'gbk', referer: SINA_REFERER });
    const batch = parseSinaRows(text);
    rows.push(...batch);
    if (batch.length < 100) break;
  }

  return rows.map((row) => ({
    code: (row.category ?? '').trim(),
    name: (row.name ?? '').trim(),
    changePct: toNumber(row.avg_changeratio) * 100,
    amount: toNumber(row.inamount) + toNumber(row.outamount),
    netAmount: toNumber(row.netamount),
    ratio: toNumber(row.ratioamount),
    leaderName: (row.ts_name ?? row.leader_name ?? '').trim(),
    leaderSymbol: (row.ts_symbol ?? row.leader_symbol ?? '').trim(),
    leaderPct: toNumber(row.ts_changeratio) * 100,
  }));
}

export async function getSectorHistory(code: string, days = 20): Promise<SectorHistoryDay[]> {
  const url =
    `${SINA_API}/MoneyFlow.ssl_bkzj_zjlrqs?page=1&num=${days}&sort=opendate&asc=0` +
    `&bankuai=${encodeURIComponent(code)}&_s_r_a=page`;
  const text = await requestText(url, { encoding: 'gbk', referer: SINA_REFERER });
  return parseSinaRows(text)
    .map((row) => {
      const netAmount = toNumber(row.netamount);
      const ratio = toNumber(row.ratioamount);
      const amount =
        Math.abs(ratio) > 1e-7
          ? Math.abs(netAmount / ratio)
          : toNumber(row.turnover) * toNumber(row.avg_price) * 1e6 * 2;
      return {
        date: (row.opendate ?? '').trim(),
        avgPrice: toNumber(row.avg_price),
        changePct: toNumber(row.avg_changeratio) * 100,
        amount,
        netAmount,
      };
    })
    .filter((row) => row.date);
}

const PUSH2EX = 'https://push2ex.eastmoney.com';
const PUSH2EX_TOKEN = '7eea3edcaed734bea9cbfc24409ed989';

export function shanghaiDate(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}${pick('month')}${pick('day')}`;
}

async function getLimitPool(
  api: 'getTopicZTPool' | 'getTopicZBPool' | 'getTopicDTPool',
  date?: string,
  sort = 'fbt:asc',
): Promise<LimitPool> {
  const day = date ?? shanghaiDate();
  const url =
    `${PUSH2EX}/${api}?ut=${PUSH2EX_TOKEN}&dpt=wz.ztzt&Pageindex=0&pagesize=500` +
    `&sort=${encodeURIComponent(sort)}&date=${day}`;
  const json = await requestJson<{
    data?: { tc?: number; qdate?: number; pool?: Record<string, unknown>[] };
  }>(url, { referer: 'https://quote.eastmoney.com/' });

  const pool = json.data?.pool ?? [];
  return {
    total: toNumber(json.data?.tc, pool.length),
    date: String(json.data?.qdate ?? day),
    stocks: pool.map((row) => ({
      code: String(row.c ?? ''),
      name: String(row.n ?? ''),
      price: toNumber(row.p) / 1000,
      changePct: toNumber(row.zdp),
      amount: toNumber(row.amount),
      floatCap: toNumber(row.ltsz),
      turnoverRate: toNumber(row.hs),
      boards: Math.max(1, toNumber(row.lbc, 1)),
      brokenTimes: toNumber(row.zbc),
      industry: String(row.hybk ?? ''),
    })),
  };
}

export function getLimitUpPool(date?: string): Promise<LimitPool> {
  return getLimitPool('getTopicZTPool', date);
}

export function getBrokenPool(date?: string): Promise<LimitPool> {
  return getLimitPool('getTopicZBPool', date);
}

/** 跌停池：以交易所收盘封单口径为准，避免用涨跌幅倒推造成的 ST/除权误判 */
export function getLimitDownPool(date?: string): Promise<LimitPool> {
  return getLimitPool('getTopicDTPool', date, 'fund:asc');
}

/** 板块成分（默认按流通市值降序，取前 100，用于估算自由流通市值与领涨股） */
export async function getSectorMembers(code: string, num = 100): Promise<SinaStock[]> {
  const url =
    `${SINA_API}/Market_Center.getHQNodeData?page=1&num=${num}&sort=nmc&asc=0` +
    `&node=${encodeURIComponent(code)}&symbol=&_s_r_a=page`;
  const text = await requestText(url, { encoding: 'gbk', referer: SINA_REFERER });
  return parseSinaRows(text).map(mapStock).filter((row) => row.code);
}
