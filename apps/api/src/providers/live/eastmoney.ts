import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR, readJsonFile, writeJsonAtomic } from './storage';

/**
 * 东方财富行业板块资金流适配。
 *
 * 设计前提：push2 / push2his 对同一 IP 的突发请求非常敏感，连续 3~4 次即 ECONNRESET。
 * 因此这里只做低频请求：
 * - clist 分页取行业板块（每页 100），一次拿到今日、5 日、10 日、20 日累计四档；
 * - 仅对资金流图表的 top4 板块按需拉 20 日真实日历史，并落盘复用；
 * - 全部结果落盘，失败时由调用方回退新浪口径。
 *
 * 字段口径（取自东财官网 bkzj/list.js）：
 * - 今日 f62/f184/f66/f69/f72/f75/f78/f81/f84/f87，成交额 f6，涨跌幅 f3
 * - 5 日 f164~f173，涨跌幅 f109；10 日 f174~f183，涨跌幅 f160
 * - 20 日累计 f252~f256；领涨股 f204/f205
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REFERER = 'https://data.eastmoney.com/';
const GAP = 650;
const HISTORY_GAP = 3_500;
const TIMEOUT = 9_000;
const CACHE_FILE = join(DATA_DIR, 'em-industry.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_CACHE_FILE = join(tmpdir(), 'a-market-em-industry.json');
const SNAPSHOT_TTL = 90_000;

const FIELDS = [
  'f12',
  'f14',
  'f2',
  'f3',
  'f6',
  'f62',
  'f184',
  'f66',
  'f69',
  'f72',
  'f75',
  'f78',
  'f81',
  'f84',
  'f87',
  'f109',
  'f160',
  'f164',
  'f165',
  'f166',
  'f168',
  'f170',
  'f172',
  'f174',
  'f175',
  'f176',
  'f178',
  'f180',
  'f182',
  'f252',
  'f253',
  'f254',
  'f255',
  'f256',
  'f204',
  'f205',
].join(',');

const HISTORY_FIELDS = 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65';

export interface EmBoardFlow {
  code: string;
  name: string;
  /** 今日涨跌幅，% */
  changePct: number;
  /** 今日成交额，元 */
  amount: number;
  mainNet: number;
  mainRatio: number;
  superNet: number;
  superRatio: number;
  largeNet: number;
  largeRatio: number;
  mediumNet: number;
  mediumRatio: number;
  smallNet: number;
  smallRatio: number;
  /** 5 日累计 */
  changePct5d: number;
  mainNet5d: number;
  mainRatio5d: number;
  superNet5d: number;
  largeNet5d: number;
  mediumNet5d: number;
  smallNet5d: number;
  /** 10 日累计 */
  changePct10d: number;
  mainNet10d: number;
  mainRatio10d: number;
  superNet10d: number;
  largeNet10d: number;
  mediumNet10d: number;
  smallNet10d: number;
  /** 20 日累计 */
  mainNet20d: number;
  superNet20d: number;
  largeNet20d: number;
  mediumNet20d: number;
  smallNet20d: number;
  leader: string;
  leaderCode: string;
}

export interface EmBoardMember {
  code: string;
  name: string;
  changePct: number;
  /** 成交额，元 */
  amount: number;
}

export interface EmFlowDay {
  /** yyyy-MM-dd */
  date: string;
  mainNet: number;
  smallNet: number;
  mediumNet: number;
  largeNet: number;
  superNet: number;
  mainRatio: number;
  close: number;
  changePct: number;
  /** 由主力净额 ÷ 主力净占比反推，元 */
  amount: number;
}

interface EmCacheFile {
  savedAt?: string;
  flows?: EmBoardFlow[];
  history?: Record<string, EmFlowDay[]>;
}

interface EmResponse {
  data?: { total?: number; diff?: Record<string, unknown>[] } | null;
}

interface EmHistoryResponse {
  data?: { name?: string; klines?: string[] } | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function shanghaiClock(): { date: string; iso: string; minutes: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  const date = `${pick('year')}${pick('month')}${pick('day')}`;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(pick('weekday'));
  return {
    date,
    iso: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
    minutes: Number(pick('hour')) * 60 + Number(pick('minute')),
    weekday,
  };
}

/* ------------------------------ 串行请求队列 ------------------------------ */

let chain: Promise<unknown> = Promise.resolve();

/** 全局串行 + 间隔：东财对突发请求敏感，宁可慢也不能被重置。 */
function serial<T>(task: () => Promise<T>, gap = GAP): Promise<T> {
  const run = chain.then(async () => {
    try {
      return await task();
    } finally {
      await sleep(gap);
    }
  });
  chain = run.catch(() => undefined);
  return run;
}

function getText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'user-agent': UA,
          referer: REFERER,
          accept: '*/*',
          connection: 'close',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`东财 HTTP ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.setTimeout(TIMEOUT, () => req.destroy(new Error('东财请求超时')));
    req.on('error', reject);
  });
}

async function getJson<T>(url: string, retries = 1): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return JSON.parse(await getText(url)) as T;
    } catch (error) {
      last = error;
      if (attempt < retries) await sleep(2_000 + Math.round(Math.random() * 1_000));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/* --------------------------------- 映射 --------------------------------- */

function mapFlow(row: Record<string, unknown>): EmBoardFlow {
  return {
    code: String(row.f12 ?? ''),
    name: String(row.f14 ?? ''),
    changePct: num(row.f3),
    amount: num(row.f6),
    mainNet: num(row.f62),
    mainRatio: num(row.f184),
    superNet: num(row.f66),
    superRatio: num(row.f69),
    largeNet: num(row.f72),
    largeRatio: num(row.f75),
    mediumNet: num(row.f78),
    mediumRatio: num(row.f81),
    smallNet: num(row.f84),
    smallRatio: num(row.f87),
    changePct5d: num(row.f109),
    mainNet5d: num(row.f164),
    mainRatio5d: num(row.f165),
    superNet5d: num(row.f166),
    largeNet5d: num(row.f168),
    mediumNet5d: num(row.f170),
    smallNet5d: num(row.f172),
    changePct10d: num(row.f160),
    mainNet10d: num(row.f174),
    mainRatio10d: num(row.f175),
    superNet10d: num(row.f176),
    largeNet10d: num(row.f178),
    mediumNet10d: num(row.f180),
    smallNet10d: num(row.f182),
    mainNet20d: num(row.f252),
    superNet20d: num(row.f253),
    largeNet20d: num(row.f254),
    mediumNet20d: num(row.f255),
    smallNet20d: num(row.f256),
    leader: String(row.f204 ?? ''),
    leaderCode: String(row.f205 ?? ''),
  };
}

/** 东财 daykline：日期,主力,小单,中单,大单,超大单,主力占比,...,收盘,涨跌幅,... */
function parseFlowDay(line: string): EmFlowDay | null {
  const fields = line.split(',');
  if (fields.length < 13) return null;
  const mainNet = num(fields[1]);
  const mainRatio = num(fields[6]);
  return {
    date: fields[0] ?? '',
    mainNet,
    smallNet: num(fields[2]),
    mediumNet: num(fields[3]),
    largeNet: num(fields[4]),
    superNet: num(fields[5]),
    mainRatio,
    close: num(fields[11]),
    changePct: num(fields[12]),
    amount: mainRatio !== 0 ? Math.abs(mainNet / (mainRatio / 100)) : 0,
  };
}

/** 今日四档是否已产生真实数据：盘前/开盘初期东财会返回全 0 的今日字段，不能冒充实时。 */
function hasIntraday(flows: EmBoardFlow[] | null): boolean {
  return Boolean(
    flows?.some((flow) => flow.mainNet !== 0 || flow.superNet !== 0 || flow.largeNet !== 0),
  );
}

/* -------------------------------- 数据请求 -------------------------------- */

/** 行业板块快照：每页上限 100，取两页拼成完整清单。 */
async function fetchBoardPages(): Promise<EmBoardFlow[]> {
  const out: EmBoardFlow[] = [];
  for (let page = 1; page <= 2; page += 1) {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=${page}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f62` +
      `&fs=m:90+s:4&fields=${FIELDS}`;
    const json = await serial(() => getJson<EmResponse>(url));
    const rows = json.data?.diff;
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows.map(mapFlow).filter((row) => row.code.startsWith('BK') && row.name));
    if (rows.length < 100) break;
  }
  return out;
}

/** 单板块真实四档日历史，倒序（最新在前）。 */
async function fetchBoardHistory(code: string, days = 21): Promise<EmFlowDay[]> {
  const url =
    `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?lmt=${days}&klt=101` +
    `&secid=90.${code}&fields1=f1,f2,f3,f7&fields2=${HISTORY_FIELDS}`;
  const json = await serial(() => getJson<EmHistoryResponse>(url), HISTORY_GAP);
  const klines = json.data?.klines ?? [];
  return klines
    .map(parseFlowDay)
    .filter((day): day is EmFlowDay => Boolean(day?.date))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/* --------------------------------- 个股行业 -------------------------------- */

interface EmStockInfoResponse {
  data?: { f57?: string; f58?: string; f127?: string } | null;
}

const INDUSTRY_TTL = 24 * 60 * 60_000;
const INDUSTRY_RETRY = 60_000;

const industryMemo = new Map<string, { at: number; value: string | null }>();
const industryPending = new Map<string, Promise<string | null>>();

function emSecid(code: string): string {
  // 北交所与深市同属 0 市场，沪市（含 9 开头）为 1
  if (/^(4|8|92)/.test(code)) return `0.${code}`;
  if (/^(6|9)/.test(code)) return `1.${code}`;
  return `0.${code}`;
}

/**
 * 个股所属行业（东财 f127）：单次请求 + 24 小时缓存，失败 10 分钟内不重试。
 * 仅用于个股页行业标签，失败返回 null，不影响个股主流程。
 */
export async function eastmoneyIndustry(code: string): Promise<string | null> {
  const hit = industryMemo.get(code);
  if (hit && Date.now() - hit.at < (hit.value ? INDUSTRY_TTL : INDUSTRY_RETRY)) return hit.value;
  const pending = industryPending.get(code);
  if (pending) return pending;
  const task = (async () => {
    try {
      const url =
        `https://push2.eastmoney.com/api/qt/stock/get?secid=${emSecid(code)}` +
        '&fields=f57,f58,f127';
      const json = await serial(() => getJson<EmStockInfoResponse>(url), 200);
      const raw = json.data?.f127;
      const value = typeof raw === 'string' && raw.trim() && raw !== '-' ? raw.trim() : null;
      industryMemo.set(code, { at: Date.now(), value });
      return value;
    } catch (error) {
      console.warn(`[eastmoney] 个股行业获取失败 ${code}，1 分钟内不重试`, error);
      industryMemo.set(code, { at: Date.now(), value: null });
      return null;
    } finally {
      industryPending.delete(code);
    }
  })();
  industryPending.set(code, task);
  return task;
}

/* ------------------------------- 两融 / 北向 ------------------------------- */

const LIQUIDITY_FILE = join(DATA_DIR, 'em-liquidity.json');
/** 旧版本落在系统临时目录，会被临时文件清理重置；仅用于一次性迁移 */
const LEGACY_LIQUIDITY_FILE = join(tmpdir(), 'a-market-em-liquidity.json');
const LIQUIDITY_TTL = 30 * 60_000;
const LIQUIDITY_RETRY = 3 * 60_000;

/**
 * 两融余额与北向成交额。
 *
 * 交易所披露滞后一个交易日：两融余额在收盘后次日才更新，北向成交额同样
 * 只有收盘数据。这里始终取最新可得日期（盘中即上一交易日），并把真实日期
 * 一并返回，供前端标注“某日真实值”，避免拿演示值冒充当前数据。
 *
 * 口径：
 * - 两融：RPTA_RZRQ_LSHJ.RZRQYE（沪深两市融资融券余额合计，元 → 亿元）
 * - 北向：RPT_MUTUAL_DEAL_HISTORY 中沪股通 001 + 深股通 003 的 DEAL_AMT（百万元 → 亿元）
 */
export interface EmLiquidity {
  /** 数据日期 yyyy-MM-dd */
  date: string;
  /** 沪深两市两融余额，亿元 */
  marginBalance: number;
  /** 近 60 个交易日两融余额（RZRQYE，亿元），按日期升序 */
  marginHistory: { date: string; balance: number }[];
  /** 北向（沪股通 + 深股通）成交额，亿元 */
  northboundTurnover: number;
  /** 近 60 个交易日北向成交额（沪股通 + 深股通合计，亿元），按日期升序；为成交总额，非净流入 */
  northboundHistory: { date: string; turnover: number }[];
}

interface LiquidityFile {
  savedAt?: string;
  value?: EmLiquidity;
}

interface EmDatacenterResponse {
  result?: { data?: Record<string, unknown>[] | null } | null;
}

const DATACENTER = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

async function fetchLiquidity(): Promise<EmLiquidity> {
  // 一次多取 60 行即可得到近 60 个交易日的历史，不额外增加请求次数。
  const marginUrl =
    `${DATACENTER}?reportName=RPTA_RZRQ_LSHJ&columns=ALL&sortColumns=DIM_DATE&sortTypes=-1` +
    '&pageNumber=1&pageSize=60&source=WEB&client=WEB';
  // 多取 60 行即可得到近 60 个交易日的成交额轨迹，请求次数不变。
  const northUrl = (type: string) =>
    `${DATACENTER}?reportName=RPT_MUTUAL_DEAL_HISTORY&columns=ALL&sortColumns=TRADE_DATE&sortTypes=-1` +
    `&pageNumber=1&pageSize=60&source=WEB&client=WEB&filter=(MUTUAL_TYPE%3D%22${type}%22)`;

  // datacenter-web 与 push2 不是同一集群，不受板块接口的突发限流影响，可并行。
  const [margin, sh, sz] = await Promise.all([
    getJson<EmDatacenterResponse>(marginUrl),
    getJson<EmDatacenterResponse>(northUrl('001')),
    getJson<EmDatacenterResponse>(northUrl('003')),
  ]);

  const marginRow = margin.result?.data?.[0];
  const marginBalance = num(marginRow?.RZRQYE) / 1e8;
  const marginDate = String(marginRow?.DIM_DATE ?? '').slice(0, 10);
  const marginHistory = (margin.result?.data ?? [])
    .map((row) => ({
      date: String(row.DIM_DATE ?? '').slice(0, 10),
      balance: num(row.RZRQYE) / 1e8,
    }))
    .filter((point) => point.date && point.balance > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((point) => ({ date: point.date, balance: Math.round(point.balance * 100) / 100 }));

  // DEAL_AMT 单位为百万元，÷100 得到亿元；沪股通 / 深股通同一天需合并后再入序列
  const northRows = [...(sh.result?.data ?? []), ...(sz.result?.data ?? [])];
  const northByDate = new Map<string, number>();
  for (const row of northRows) {
    const day = String(row.TRADE_DATE ?? '').slice(0, 10);
    if (!day) continue;
    northByDate.set(day, (northByDate.get(day) ?? 0) + num(row.DEAL_AMT) / 100);
  }
  const northboundHistory = [...northByDate.entries()]
    .filter(([, turnover]) => turnover > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, turnover]) => ({ date: day, turnover: Math.round(turnover * 100) / 100 }));
  const northboundTurnover = northboundHistory[northboundHistory.length - 1]?.turnover ?? 0;
  const northDate = northboundHistory[northboundHistory.length - 1]?.date ?? '';

  const date = northDate || marginDate;
  if (!(marginBalance > 0) || !(northboundTurnover > 0) || !date) {
    throw new Error('两融/北向数据为空');
  }
  return {
    date,
    marginBalance: Math.round(marginBalance * 100) / 100,
    marginHistory,
    northboundTurnover: Math.round(northboundTurnover * 100) / 100,
    northboundHistory,
  };
}

let liquidityMemo: { at: number; value: EmLiquidity | null } | null = null;
let liquidityLoading: Promise<EmLiquidity | null> | null = null;

/** 两融/北向最新披露值：30 分钟内复用；失败后 3 分钟内不重试，优先回退磁盘缓存。 */
export async function eastmoneyLiquidity(): Promise<EmLiquidity | null> {
  if (liquidityMemo) {
    const age = Date.now() - liquidityMemo.at;
    if (liquidityMemo.value ? age < LIQUIDITY_TTL : age < LIQUIDITY_RETRY) return liquidityMemo.value;
  }
  if (liquidityLoading) return liquidityLoading;
  liquidityLoading = (async () => {
    try {
      const value = await fetchLiquidity();
      liquidityMemo = { at: Date.now(), value };
      await writeJsonAtomic(LIQUIDITY_FILE, { savedAt: new Date().toISOString(), value }).catch(
        () => undefined,
      );
      return value;
    } catch (error) {
      console.warn('[eastmoney] 两融/北向刷新失败，回退磁盘缓存', error);
      let value: EmLiquidity | null = null;
      let parsed = await readJsonFile<LiquidityFile>(LIQUIDITY_FILE);
      if (!parsed) {
        parsed = await readJsonFile<LiquidityFile>(LEGACY_LIQUIDITY_FILE);
        if (parsed) await writeJsonAtomic(LIQUIDITY_FILE, parsed).catch(() => undefined);
      }
      // 无磁盘缓存则交给调用方回退演示值；旧缓存缺少历史序列时按空序列处理
      if (parsed?.value?.date && parsed.value.marginBalance > 0) {
        value = {
          ...parsed.value,
          marginHistory: parsed.value.marginHistory ?? [],
          northboundHistory: parsed.value.northboundHistory ?? [],
        };
      }
      liquidityMemo = { at: Date.now(), value };
      return value;
    } finally {
      liquidityLoading = null;
    }
  })();
  return liquidityLoading;
}

/* ------------------------------- 行业板块仓库 ------------------------------- */

export class EastmoneyIndustry {
  private flows: EmBoardFlow[] | null = null;
  private savedAt = 0;
  private history: Record<string, EmFlowDay[]> = {};
  private members = new Map<string, { at: number; rows: EmBoardMember[] }>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  private historyQueue: Promise<void> | null = null;
  /** 日线补齐的退避状态：收盘后接口未更新时避免高频重试 */
  private readonly historyRetry = new Map<string, { failures: number; nextAt: number }>();
  private lastHistoryWrite = 0;

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let parsed = await readJsonFile<EmCacheFile>(CACHE_FILE);
      if (!parsed) {
        parsed = await readJsonFile<EmCacheFile>(LEGACY_CACHE_FILE);
        if (parsed) await writeJsonAtomic(CACHE_FILE, parsed).catch(() => undefined);
      }
      if (parsed) {
        if (Array.isArray(parsed.flows) && parsed.flows.length >= 50) {
          this.flows = parsed.flows;
          this.savedAt = Date.parse(parsed.savedAt ?? '') || 0;
        }
        if (parsed.history) this.history = parsed.history;
      }
      this.loaded = true;
    })();
    return this.loading;
  }

  private fresh(): boolean {
    return Boolean(this.flows) && Date.now() - this.savedAt < SNAPSHOT_TTL;
  }

  /** 盘中若快照不是今天的，则不能冒充“今日实时”，交给新浪回退。 */
  private usable(): boolean {
    // 今日四档全 0 的快照（盘前/开盘初期）同样不能冒充实时
    if (!this.flows || !hasIntraday(this.flows)) return false;
    const clock = shanghaiClock();
    const saved = new Date(this.savedAt);
    const savedDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .format(saved)
      .replace(/\D/g, '');
    if (savedDate === clock.date) return true;
    // 盘前/午休前用上一交易日收盘快照仍然成立
    return clock.minutes < 9 * 60 + 30;
  }

  /** 今日四档快照；过期则在后台刷新并返回当前可用值。 */
  async liveFlows(): Promise<EmBoardFlow[] | null> {
    await this.ensureLoaded();
    if (!this.fresh()) void this.refresh();
    if (!this.flows || !this.usable()) return null;
    return this.flows;
  }

  /** 当前板块快照的写入时间（ISO）；无快照返回 null，供页面标注快照日期 */
  snapshotAsOf(): string | null {
    return this.savedAt > 0 ? new Date(this.savedAt).toISOString() : null;
  }

  /** 图表所需的 20 日真实日历史：立即返回缓存（含收盘前的旧缓存），缺失部分后台补齐。 */
  async dailyHistory(codes: readonly string[]): Promise<Record<string, EmFlowDay[]>> {
    await this.ensureLoaded();
    const out: Record<string, EmFlowDay[]> = {};
    for (const code of codes) {
      const cached = this.history[code];
      // 收盘后旧缓存仍然展示，避免当日日线尚未更新时图表整段消失；
      // 新鲜度由 fillHistory 的退避队列负责补齐。
      if (cached && cached.length > 0) out[code] = cached;
    }
    void this.fillHistory(codes);
    return out;
  }

  /**
   * 行业板块成分股（成交额倒序）。板块清单未就绪时返回空数组，
   * 不在个股页额外触发整表刷新；单板块结果缓存 10 分钟。
   */
  async boardMembers(industryName: string | null, limit = 10): Promise<EmBoardMember[]> {
    if (!industryName) return [];
    await this.ensureLoaded();
    const board = this.flows?.find((flow) => flow.name === industryName);
    if (!board) return [];
    const hit = this.members.get(board.code);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.rows.slice(0, limit);
    try {
      const url =
        `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${Math.max(limit, 10)}&po=1&np=1` +
        `&fltt=2&invt=2&fid=f6&fs=b:${board.code}&fields=f12,f14,f3,f6`;
      const json = await serial(() => getJson<EmResponse>(url));
      const rows = (json.data?.diff ?? [])
        .map((row) => ({
          code: String(row.f12 ?? ''),
          name: String(row.f14 ?? ''),
          changePct: num(row.f3),
          amount: num(row.f6),
        }))
        .filter((row) => /^\d{6}$/.test(row.code) && row.name);
      this.members.set(board.code, { at: Date.now(), rows });
      return rows.slice(0, limit);
    } catch (error) {
      console.warn(`[eastmoney] 行业成分获取失败 ${board.name}`, error);
      return [];
    }
  }

  private staleHistory(days: EmFlowDay[]): boolean {
    const latest = days[0]?.date ?? '';
    if (!latest) return true;
    const clock = shanghaiClock();
    // 收盘后若历史还没更新到当天，补一次（仅工作日，避免周末反复请求）
    if (clock.weekday >= 1 && clock.weekday <= 5 && clock.minutes >= 15 * 60 + 10 && latest !== clock.iso) {
      return true;
    }
    return Date.now() - Date.parse(latest) > 4 * 86_400_000;
  }

  /** 日线补齐失败或接口尚未更新当日数据时的指数退避：5 分钟起，最长 30 分钟。 */
  private backoffHistory(code: string): void {
    const failures = (this.historyRetry.get(code)?.failures ?? 0) + 1;
    const delay = Math.min(30 * 60_000, 5 * 60_000 * 2 ** (failures - 1));
    this.historyRetry.set(code, { failures, nextAt: Date.now() + delay });
  }

  private fillHistory(codes: readonly string[]): Promise<void> {
    if (this.historyQueue) return this.historyQueue;
    const missing = codes.filter((code) => {
      const cached = this.history[code];
      if (cached && cached.length > 0 && !this.staleHistory(cached)) return false;
      return Date.now() >= (this.historyRetry.get(code)?.nextAt ?? 0);
    });
    if (missing.length === 0) return Promise.resolve();
    this.historyQueue = (async () => {
      for (const code of missing) {
        try {
          const days = await fetchBoardHistory(code);
          if (days.length >= 5) {
            this.history[code] = days;
            this.persistHistory();
          }
          // 收盘后接口还没更新当日日线：仍算未完成，退避后再补，不再每 3 分钟回源
          if (this.history[code] && !this.staleHistory(this.history[code])) {
            this.historyRetry.delete(code);
          } else {
            this.backoffHistory(code);
          }
        } catch {
          // 单板块失败不影响表格数据，退避后再试
          this.backoffHistory(code);
        }
      }
    })().finally(() => {
      this.historyQueue = null;
    });
    return this.historyQueue;
  }

  private refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (this.fresh()) return Promise.resolve();
    this.refreshing = (async () => {
      try {
        const flows = await fetchBoardPages();
        if (flows.length >= 50 && hasIntraday(flows)) {
          this.flows = flows;
          this.savedAt = Date.now();
          await this.persist();
        } else if (flows.length >= 50) {
          console.warn('[eastmoney] 今日四档全为 0（盘前/开盘初期），不覆盖上一份有效快照');
        }
      } catch (error) {
        console.warn('[eastmoney] 行业板块快照刷新失败，沿用旧缓存/新浪回退', error);
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private async persist(): Promise<void> {
    try {
      await writeJsonAtomic(CACHE_FILE, {
        savedAt: new Date(this.savedAt).toISOString(),
        flows: this.flows,
        history: this.history,
      });
    } catch (error) {
      console.warn('[eastmoney] 行业快照写盘失败', error);
    }
  }

  private persistHistory(): void {
    if (Date.now() - this.lastHistoryWrite < 60_000) return;
    this.lastHistoryWrite = Date.now();
    void this.persist();
  }
}
