import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMockDataset, type MarketOverview, type StockPayload } from '@am/contracts';
import { FallbackProvider } from '../apps/api/src/providers/fallback';
import { LiveProvider } from '../apps/api/src/providers/live';
import type { EmBoardFlow } from '../apps/api/src/providers/live/eastmoney';
import type {
  LimitPool,
  SectorHistoryDay,
  SinaSectorFlow,
  SinaSectorQuote,
  SinaStock,
} from '../apps/api/src/providers/live/sina';
import { toTencentSymbol, type DailyBar, type TencentQuote } from '../apps/api/src/providers/live/tencent';
import { ProviderError, type MarketDataProvider } from '../apps/api/src/providers/types';

const DEMO = buildMockDataset();
const DEMO_STOCK = DEMO.stocks['300308'];

const NOT_USED = async (): Promise<never> => {
  throw new Error('测试桩未实现该方法');
};

function stub(overrides: Partial<MarketDataProvider>): MarketDataProvider {
  return {
    id: 'stub',
    label: '测试渠道',
    getOverview: NOT_USED,
    getTape: NOT_USED,
    getFlow: NOT_USED,
    getMainlines: NOT_USED,
    getStockList: NOT_USED,
    getStock: async () => null,
    getCycle: NOT_USED,
    getUniverse: NOT_USED,
    search: NOT_USED,
    ...overrides,
  } as MarketDataProvider;
}

/* ------------------------------- 代码映射 ------------------------------- */

test('腾讯代码映射：北交所 4/8/92 段不再误判为沪市', () => {
  assert.equal(toTencentSymbol('920799'), 'bj920799');
  assert.equal(toTencentSymbol('830799'), 'bj830799');
  assert.equal(toTencentSymbol('430047'), 'bj430047');
  assert.equal(toTencentSymbol('600519'), 'sh600519');
  assert.equal(toTencentSymbol('900901'), 'sh900901');
  assert.equal(toTencentSymbol('000001'), 'sz000001');
  assert.equal(toTencentSymbol('300308'), 'sz300308');
});

/* ---------------------------- 个股错误语义 ----------------------------- */

test('实时报价不存在时保持 404 语义，不用演示数据冒充', async () => {
  const provider = new FallbackProvider(
    stub({ getStock: async () => null }),
    stub({ getStock: async () => DEMO_STOCK }),
  );
  assert.equal(await provider.getStock('999999'), null);
});

test('实时 503 且无缓存/演示时原样抛出，不误报未找到', async () => {
  const provider = new FallbackProvider(
    stub({
      getStock: async () => {
        throw new ProviderError('K 线数据过期：最新 2020-04-28', 503, 'DATA_STALE');
      },
    }),
    stub({ getStock: async () => null }),
  );
  await assert.rejects(provider.getStock('830799'), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.reason, 'DATA_STALE');
    return true;
  });
});

test('实时未知错误且无演示数据时归一为 502 DATA_UNAVAILABLE', async () => {
  const provider = new FallbackProvider(
    stub({
      getStock: async () => {
        throw new Error('ECONNRESET');
      },
    }),
    stub({ getStock: async () => null }),
  );
  await assert.rejects(provider.getStock('300308'), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.statusCode, 502);
    assert.equal(error.reason, 'DATA_UNAVAILABLE');
    return true;
  });
});

test('实时失败但存在演示快照时回落演示，并保留 demo 标记', async () => {
  const provider = new FallbackProvider(
    stub({
      getStock: async () => {
        throw new ProviderError('K 线数据过期', 503, 'DATA_STALE');
      },
    }),
    stub({ getStock: async () => DEMO_STOCK }),
  );
  const stock = await provider.getStock('300308');
  assert.equal(stock?.profile.code, '300308');
  assert.equal(stock?.source.mode, 'demo');
});

test('实时成功后再次失败时回放最近成功数据并标注上游不可用', async () => {
  let calls = 0;
  const provider = new FallbackProvider(
    stub({
      getStock: async (): Promise<StockPayload> => {
        calls += 1;
        if (calls === 1) return DEMO_STOCK;
        throw new ProviderError('上游超时', 502);
      },
    }),
    stub({ getStock: async () => null }),
  );
  await provider.getStock('300308');
  const replay = await provider.getStock('300308');
  assert.equal(replay?.profile.code, '300308');
  assert.match(replay?.source.note ?? '', /上游暂时不可用，展示最近一次成功数据/);
});

/* ---------------------------- 行业资金流实时链路 ---------------------------- */

function emBoard(index: number, overrides: Partial<EmBoardFlow> = {}): EmBoardFlow {
  const inflow = index < 30;
  const sign = inflow ? 1 : -1;
  return {
    code: `BK${String(index).padStart(4, '0')}`,
    name: `行业${String(index).padStart(2, '0')}`,
    changePct: sign * (1 + index / 10),
    amount: 100e8,
    mainNet: sign * (30 - index) * 1e8,
    mainRatio: 3,
    superNet: Math.max(1, 20 - index) * 0.5e8,
    superRatio: 1,
    largeNet: Math.max(1, 10 - index) * 0.3e8,
    largeRatio: 1,
    mediumNet: -2e8,
    mediumRatio: -0.5,
    smallNet: -1e8,
    smallRatio: -0.5,
    changePct5d: 2,
    mainNet5d: sign * 40e8,
    mainRatio5d: 3,
    superNet5d: sign * 25e8,
    largeNet5d: sign * 15e8,
    mediumNet5d: -5e8,
    smallNet5d: -3e8,
    changePct10d: 3,
    mainNet10d: sign * 60e8,
    mainRatio10d: 3,
    superNet10d: sign * 35e8,
    largeNet10d: sign * 25e8,
    mediumNet10d: -10e8,
    smallNet10d: -5e8,
    mainNet20d: sign * 80e8,
    superNet20d: sign * 45e8,
    largeNet20d: sign * 35e8,
    mediumNet20d: -12e8,
    smallNet20d: -8e8,
    leader: '测试股',
    leaderCode: '600000',
    ...overrides,
  };
}

function sinaQuote(code: string, name: string, amount: number): SinaSectorQuote {
  return {
    code,
    name,
    count: 50,
    avgPrice: 10,
    changePct: 1,
    volume: 1e8,
    amount,
    leaderSymbol: '600000',
    leaderPct: 3,
    leaderName: '测试股',
  };
}

function sinaFlow(code: string, name: string, netAmount: number): SinaSectorFlow {
  return {
    code,
    name,
    changePct: netAmount >= 0 ? 1 : -1,
    amount: Math.abs(netAmount) * 10,
    netAmount,
    ratio: 1,
    leaderName: '测试股',
    leaderSymbol: '600000',
    leaderPct: 2,
  };
}

function historyDays(count: number, netAmount: number): SectorHistoryDay[] {
  return Array.from({ length: count }, (_, i) => ({
    date: `2026-10-${String(28 - i).padStart(2, '0')}`,
    avgPrice: 10,
    changePct: netAmount >= 0 ? 0.5 : -0.5,
    amount: 1e9,
    netAmount,
  }));
}

test('实时东财链路：资金水位与行业表同源，桑基只保留正贡献且两端守恒', async () => {
  const flows = Array.from({ length: 40 }, (_, i) => emBoard(i));
  const provider = new LiveProvider();
  Object.assign(provider as unknown as Record<string, unknown>, {
    emFlows: async () => flows,
    quotes: async () => new Map(),
    liquidity: async () => null,
    emIndustry: { dailyHistory: async () => ({}) },
  });

  const payload = await provider.getFlow();
  assert.equal(payload.capitalBasis, 'eastmoney');
  assert.equal(payload.netBasis, 'main');

  const day = payload.periods[0];
  assert.equal(day.key, '1d');
  assert.equal(payload.capital.superLarge, Math.round(day.totalSuperNet * 10) / 10);
  assert.equal(
    payload.capital.large,
    Math.round((day.totalMainNet - day.totalSuperNet) * 10) / 10,
  );

  const { nodes, links } = payload.sankey;
  assert.ok(nodes.length > 0 && links.length > 0);
  for (const link of links) assert.ok(link.value > 0, '桑基不应出现负贡献连线');

  const sources = nodes.filter((node) => node.kind === 'source');
  assert.deepEqual(
    sources.map((node) => node.id).sort(),
    ['src-large', 'src-super'],
    '源节点 id 必须与前端颜色表一致',
  );
  for (const node of nodes) {
    const sum = links
      .filter((link) => (node.kind === 'source' ? link.source : link.target) === node.id)
      .reduce((total, link) => total + link.value, 0);
    assert.ok(Math.abs(sum - node.value) <= 0.15, `${node.name} 两端应守恒`);
  }
  const targets = nodes.filter((node) => node.kind === 'target');
  assert.equal(targets[targets.length - 1]?.name, '其他行业');
  assert.ok(targets.every((node) => node.value > 0));
});

test('实时新浪回退：单板块日线缺失时最新行仍保留，区间累计显式置空', async () => {
  const sectors = [sinaQuote('new_1', '行业A', 10e8), sinaQuote('new_2', '行业B', 20e8)];
  const flows = [sinaFlow('new_1', '行业A', 1.2e8), sinaFlow('new_2', '行业B', -0.6e8)];
  const provider = new LiveProvider();
  Object.assign(provider as unknown as Record<string, unknown>, {
    emFlows: async () => null,
    sectorQuotes: async () => sectors,
    sectorFlows: async () => flows,
    marketFund: async () => ({
      mainNetIn: 0,
      superFlow: 8e8,
      bigFlow: 4e8,
      normalFlow: -2e8,
      smallFlow: -1e8,
      history: [],
      fiveDay: [],
    }),
    quotes: async () => new Map(),
    liquidity: async () => null,
    sectorHistory: async (code: string) => (code === 'new_1' ? [] : historyDays(20, -0.5e8)),
  });

  const payload = await provider.getFlow();
  assert.equal(payload.capitalBasis, 'tencent-index');
  assert.equal(payload.netBasis, 'all');
  assert.deepEqual(payload.sankey, { unit: '亿元', nodes: [], links: [] });

  const day = payload.periods.find((period) => period.key === '1d');
  assert.ok(day);
  assert.equal(day.totalSuperNet, 0);
  assert.ok(day.industries.every((row) => row.superNet === 0 && row.largeNet === 0));

  const rowA = day.industries.find((row) => row.name === '行业A');
  assert.ok(rowA, '日线缺失的板块仍应出现在最新表');
  assert.equal(rowA.mainNet, 1.2);
  assert.equal(rowA.mainNetRange, null);

  const fiveDay = payload.periods.find((period) => period.key === '5d');
  assert.ok(fiveDay);
  assert.equal(fiveDay.industries.some((row) => row.name === '行业A'), false);

  const rowB = day.industries.find((row) => row.name === '行业B');
  assert.ok(rowB);
  assert.equal(rowB.mainNet, -0.5);
  assert.equal(rowB.mainNetRange, -10);

  for (const series of payload.history.series) {
    assert.ok(
      ['brass', 'steel', 'clay', 'muted'].includes(series.tone),
      '轨迹颜色只能使用中性分类色',
    );
  }
});

test('实时失败回落演示时写入显式告警说明', async () => {
  const provider = new FallbackProvider(
    stub({
      getFlow: async () => {
        throw new Error('ECONNRESET');
      },
    }),
    stub({ getFlow: async () => DEMO.flow }),
  );
  const flow = await provider.getFlow();
  assert.equal(flow.source.mode, 'demo');
  assert.match(flow.source.note ?? '', /实时数据不可用（ECONNRESET）/);
});

/* ----------------------------- 盘面分区降级 ----------------------------- */

const EMPTY_POOL: LimitPool = { total: 0, date: '20261126', stocks: [] };

function overviewQuote(): TencentQuote {
  return {
    symbol: 'sh000001',
    code: '000001',
    name: '上证指数',
    price: 3200.12,
    prevClose: 3190,
    open: 3195,
    high: 3210,
    low: 3185,
    change: 10.12,
    changePct: 0.32,
    volume: 1e8,
    amountWan: 4.2e7,
    turnoverRate: 0,
    pe: 0,
    pb: 0,
    floatCap: 0,
    marketCap: 0,
    time: '20261126150000',
  };
}

function overviewStock(): SinaStock {
  return {
    symbol: 'sh600000',
    code: '600000',
    name: '浦发银行',
    price: 10,
    prevClose: 9.9,
    change: 0.1,
    changePct: 1.01,
    open: 9.9,
    high: 10.1,
    low: 9.8,
    volume: 1000,
    amount: 1e8,
    pe: 5,
    pb: 0.5,
    marketCapWan: 1e6,
    floatCapWan: 8e5,
    turnoverRate: 0.2,
  };
}

function overviewBars(): DailyBar[] {
  return [
    { date: '2026-11-24', open: 3180, close: 3190, high: 3200, low: 3170, volume: 1e8 },
    { date: '2026-11-25', open: 3190, close: 3200, high: 3210, low: 3180, volume: 1.1e8 },
  ];
}

test('盘面辅助分区失败时保留指数/宽度，并显式标注降级', async () => {
  const provider = new LiveProvider();
  Object.assign(provider as unknown as Record<string, unknown>, {
    quotes: async () => new Map([['sh000001', overviewQuote()]]),
    stocks: async () => [overviewStock()],
    sectorQuotes: async () => {
      throw new Error('行业快照不可用');
    },
    sectorFlows: async () => {
      throw new Error('行业资金不可用');
    },
    emFlows: async () => null,
    minute: async () => ({ date: '2026-11-26', points: [] }),
    kline: async () => overviewBars(),
    limitUpPool: async () => EMPTY_POOL,
    brokenPool: async () => EMPTY_POOL,
  });

  const build = () => (provider as unknown as { buildOverview: () => Promise<MarketOverview> }).buildOverview();
  const overview = await build();

  assert.equal(overview.indices.length, 1);
  assert.equal(overview.breadth.up, 1);
  assert.equal(overview.breadth.down, 0);
  assert.deepEqual(overview.sectors, []);
  assert.match(overview.insights[0].text, /行业资金数据暂缺/);
  for (const section of ['行业', '成交额同比']) {
    assert.ok(overview.degraded?.includes(section), `应标注降级分区：${section}`);
  }
  assert.ok(!(overview.source.note ?? '').includes('上游暂时不可用'));

  // 第一次成功后，涨停池失败应回放同交易日的成功数据，而不是整页降级
  Object.assign(provider as unknown as Record<string, unknown>, {
    limitUpPool: async () => {
      throw new Error('涨停池不可用');
    },
    brokenPool: async () => {
      throw new Error('炸板池不可用');
    },
  });
  const replayed = await build();
  assert.equal(replayed.breadth.limitUp, 0);
  assert.ok(replayed.degraded?.includes('涨停池沿用最近成功数据'));
  assert.equal(replayed.indices.length, 1);
});

/* --------------------------- P1：来源/日期/口径标注 --------------------------- */

function klineBars(count: number): DailyBar[] {
  return Array.from({ length: count }, (_, i) => {
    const date = new Date(Date.UTC(2026, 10, 16 + i));
    return {
      date: date.toISOString().slice(0, 10),
      open: 3180 + i,
      close: 3190 + i,
      high: 3200 + i,
      low: 3170 + i,
      volume: 1e8,
    };
  });
}

function overviewProvider(overrides: Record<string, unknown> = {}): LiveProvider {
  const provider = new LiveProvider();
  Object.assign(provider as unknown as Record<string, unknown>, {
    quotes: async () => new Map([['sh000001', overviewQuote()]]),
    stocks: async () => [overviewStock()],
    sectorQuotes: async () => [],
    sectorFlows: async () => [],
    emFlows: async () => null,
    liquidity: async () => null,
    marketFund: async () => null,
    minute: async () => ({ date: '2026-11-25', points: [] }),
    kline: async () => overviewBars(),
    limitUpPool: async () => EMPTY_POOL,
    brokenPool: async () => EMPTY_POOL,
    ...overrides,
  });
  return provider;
}

function buildOverviewOf(provider: LiveProvider): Promise<MarketOverview> {
  return (provider as unknown as { buildOverview: () => Promise<MarketOverview> }).buildOverview();
}

test('行业来源按实际口径标注：东财四档 / 新浪回退 / 缺失', async () => {
  const east = overviewProvider({
    emFlows: async () => Array.from({ length: 40 }, (_, i) => emBoard(i)),
    emIndustry: { snapshotAsOf: () => '2026-11-21T07:30:00.000Z' },
  });
  const eastOverview = await buildOverviewOf(east);
  assert.equal(eastOverview.sectorBasis, 'eastmoney');
  assert.equal(eastOverview.sectors.length, 40);
  assert.equal(eastOverview.sectorAsOf, '2026-11-21T07:30:00.000Z');
  assert.match(eastOverview.source.note ?? '', /东财真实四档/);
  assert.match(eastOverview.source.note ?? '', /快照 2026-11-21/);

  const fallback = overviewProvider({
    sectorQuotes: async () => [sinaQuote('new_1', '行业A', 10e8), sinaQuote('new_2', '行业B', 20e8)],
    sectorFlows: async () => [sinaFlow('new_1', '行业A', 1e8), sinaFlow('new_2', '行业B', -1e8)],
  });
  const sinaOverview = await buildOverviewOf(fallback);
  assert.equal(sinaOverview.sectorBasis, 'sina');
  assert.equal(sinaOverview.sectors.length, 2);
  assert.match(sinaOverview.source.note ?? '', /新浪回退口径/);

  const missing = await buildOverviewOf(overviewProvider());
  assert.equal(missing.sectorBasis, 'missing');
  assert.match(missing.source.note ?? '', /行业数据暂缺/);
});

test('分时日期校验：只接受报价日/最近交易日，并暴露数据日期', async () => {
  const points = [
    { t: '09:30', price: 3195, avg: 3195, volume: 1 },
    { t: '09:31', price: 3196, avg: 3195.5, volume: 2 },
  ];
  const accepted = await buildOverviewOf(
    overviewProvider({ minute: async () => ({ date: '2026-11-25', points }) }),
  );
  assert.equal(accepted.intraday.date, '2026-11-25');
  assert.equal(accepted.intraday.points.length, 2);
  assert.ok(!accepted.degraded?.includes('分时'));

  const rejected = await buildOverviewOf(
    overviewProvider({ minute: async () => ({ date: '2026-11-20', points }) }),
  );
  assert.equal(rejected.intraday.date, undefined);
  assert.equal(rejected.intraday.points.length, 0);
  assert.ok(rejected.degraded?.includes('分时'), '日期不符必须标注分时降级');

  const pool = await buildOverviewOf(overviewProvider());
  assert.equal(pool.breadth.poolDate, '2026-11-26');
});

test('日K不足时成交额同比暂缺，量能分项不参与加权', async () => {
  const short = await buildOverviewOf(overviewProvider());
  assert.equal(short.breadth.turnoverBasis, 'unavailable');
  assert.equal(short.breadth.prevTurnover, 0);
  assert.equal(short.breadth.turnoverMa5, 0);
  const volume = short.breadth.sentiment.factors.find((factor) => factor.key === 'volume');
  assert.ok(volume);
  assert.equal(volume.available, false);
  assert.equal(volume.contribution, 0);
  assert.match(short.breadth.sentiment.caveat, /量能比.*暂缺/);
  assert.match(short.insights.find((item) => item.id === 'turnover')?.text ?? '', /同比暂缺/);
  assert.ok(short.degraded?.includes('成交额同比'));

  const full = await buildOverviewOf(overviewProvider({ kline: async () => klineBars(10) }));
  assert.equal(full.breadth.turnoverBasis, 'index-proxy');
  assert.ok(full.breadth.prevTurnover > 0);
  assert.ok(full.breadth.turnoverMa5 > 0);
  assert.equal(
    full.breadth.sentiment.factors.find((factor) => factor.key === 'volume')?.available,
    true,
  );
  assert.match(full.insights.find((item) => item.id === 'turnover')?.text ?? '', /较上一交易日/);
});

test('结构速读：全流出不给 topTwo，down=0 时涨跌比暂缺，链接按语义 id', async () => {
  const overview = await buildOverviewOf(
    overviewProvider({
      sectorQuotes: async () => [sinaQuote('new_1', '行业A', 10e8), sinaQuote('new_2', '行业B', 20e8)],
      sectorFlows: async () => [sinaFlow('new_1', '行业A', -1.2e8), sinaFlow('new_2', '行业B', -0.6e8)],
    }),
  );

  assert.ok(overview.sectors.every((sector) => sector.netInflow < 0));
  assert.match(overview.insights[0].text, /整体净流出/);
  assert.match(overview.insights[1].text, /涨跌比暂缺/);
  assert.deepEqual(
    overview.insights.map((item) => item.id),
    ['sector', 'breadth', 'turnover', 'sentiment'],
  );
  assert.deepEqual(
    overview.insights.map((item) => item.href),
    ['/flow', '/mainlines', '/flow', '/mainlines'],
  );
});

test('涨停池含北交所时按沪深A股过滤，宽度/分布/梯队同口径', async () => {
  const pool: LimitPool = {
    total: 2,
    date: '20261126',
    stocks: [
      {
        code: '600000',
        name: '浦发银行',
        price: 10,
        changePct: 10,
        amount: 1e8,
        floatCap: 1e9,
        turnoverRate: 1,
        boards: 2,
        brokenTimes: 0,
        industry: '银行',
      },
      {
        code: '830799',
        name: '北交测试',
        price: 10,
        changePct: 30,
        amount: 1e8,
        floatCap: 1e9,
        turnoverRate: 1,
        boards: 3,
        brokenTimes: 0,
        industry: '测试',
      },
    ],
  };
  const overview = await buildOverviewOf(overviewProvider({ limitUpPool: async () => pool }));

  assert.equal(overview.breadth.limitUp, 1);
  assert.equal(overview.distribution.find((bucket) => bucket.kind === 'limitUp')?.count, 1);
  assert.ok(overview.ladders.every((group) => !group.stocks.includes('北交测试')));
  assert.ok(!overview.ladders.some((group) => group.level === '3板'));
  assert.equal(
    overview.distribution.reduce((sum, bucket) => sum + bucket.count, 0),
    overview.breadth.up + overview.breadth.down + overview.breadth.flat,
  );
});

test('搜索“盘面结构”指向首页路由', async () => {
  const provider = new LiveProvider();
  Object.assign(provider as unknown as Record<string, unknown>, { stocks: async () => [] });
  const items = await provider.search('盘面');
  const hit = items.find((item) => item.label === '盘面结构');
  assert.ok(hit, '搜索应返回盘面模块');
  assert.equal(hit.href, '/');
  assert.ok(items.every((item) => !item.href.startsWith('/overview')));
});
