import {
  buildMockDataset,
  FUTURES_CAVEATS,
  FUTURES_MODEL_VERSION,
  FUTURES_PRODUCT_KEYS,
  FUTURES_PRODUCT_META,
  RISK_CAVEATS,
  RISK_MODEL_VERSION,
  RISK_STATE_LABEL,
  riskStateFromScore,
  type FuturesPayload,
  type FuturesProduct,
  type FuturesProductKey,
  type FuturesTrendPoint,
  type RiskAxis,
  type RiskObservation,
  type RiskPayload,
  type RiskSubSignal,
} from '@am/contracts';
import type { MarketDataProvider } from './types';

function demoSig(
  key: string,
  label: string,
  value: number,
  unit: string,
  percentile: number | null,
  asOf: string,
  source: string,
  note?: string,
): RiskSubSignal {
  return { key, label, value, unit, percentile, asOf, source, note };
}

/**
 * 演示渠道：使用确定性种子生成的完整行情快照。
 * 同一交易日多次请求结果一致，便于前端联调与视觉回归。
 * 真实渠道接入后，可作为降级兜底（fallback）保留。
 */
export class DemoProvider implements MarketDataProvider {
  readonly id = 'demo';
  readonly label = '演示数据 · 结构引擎';

  async getOverview() {
    return buildMockDataset().overview;
  }

  async getTape() {
    const overview = buildMockDataset().overview;
    return {
      asOf: overview.asOf,
      time: '15:00',
      session: overview.session,
      sessionLabel: overview.sessionLabel,
      indices: overview.indices,
      breadth: {
        up: overview.breadth.up,
        down: overview.breadth.down,
        turnover: overview.breadth.turnover,
      },
      source: overview.source,
    };
  }

  async getFlow() {
    return buildMockDataset().flow;
  }

  async getMainlines() {
    return buildMockDataset().mainlines;
  }

  async getStockList() {
    return buildMockDataset().stockList;
  }

  async getStock(code: string) {
    return buildMockDataset().stocks[code] ?? null;
  }

  async getCycle() {
    return buildMockDataset().cycle;
  }

  async getUniverse() {
    return buildMockDataset().universe;
  }

  async getRisk(): Promise<RiskPayload> {
    const overview = buildMockDataset().overview;
    const asOf = overview.asOf;
    const breadth = overview.breadth;
    const axes: RiskAxis[] = [
      {
        key: 'volatility',
        name: '波动',
        score: 58,
        scoreBasis: '252日分位',
        state: riskStateFromScore(58),
        validation: 'validated_state',
        headline: '沪深300 20日已实现波动 18.6% · 分位 58',
        detail: '演示快照：同步状态轴，高波动只确认压力，不领先。',
        asOf,
        source: '演示数据 · 沪深300 日K',
        subSignals: [demoSig('vol20', '20日已实现波动', 18.6, '%', 58, asOf, '演示数据')],
      },
      {
        key: 'trend',
        name: '趋势',
        score: 55,
        scoreBasis: '回撤合成分位',
        state: riskStateFromScore(55),
        validation: 'observation',
        headline: '距60日高点 -3.2% · 距MA60 +0.8%',
        detail: '演示快照：趋势只描述位置，回测无区分度。',
        asOf,
        source: '演示数据 · 沪深300 日K',
        subSignals: [
          demoSig('drawdown60', '距60日高点', -3.2, '%', 55, asOf, '演示数据'),
          demoSig('ma60', '距MA60', 0.8, '%', 48, asOf, '演示数据'),
        ],
      },
      {
        key: 'breadth',
        name: '广度',
        score: 44,
        scoreBasis: '日内合成分',
        state: riskStateFromScore(44),
        validation: 'not_backtestable',
        headline: `上涨 ${breadth.up} 家 · 下跌 ${breadth.down} 家 · 跌停 ${breadth.limitDown} 家`,
        detail: '演示快照：广度尚未落盘历史序列，只做当日描述。',
        asOf,
        source: '演示数据',
        subSignals: [
          demoSig('up-share', '上涨占比', 48, '%', null, asOf, '演示数据'),
          demoSig('limit-down-share', '跌停占比', 0.2, '%', null, asOf, '演示数据'),
        ],
      },
      {
        key: 'volume',
        name: '量能',
        score: 46,
        scoreBasis: '252日分位',
        state: riskStateFromScore(46),
        validation: 'observation',
        headline: `成交额 ${(breadth.turnover / 10000).toFixed(2)} 万亿 · 5日均额可比`,
        detail: '演示快照：放量需结合价格与广度解读。',
        asOf,
        source: '演示数据',
        subSignals: [demoSig('turnover', '全市场成交额', breadth.turnover, '亿元', 46, asOf, '演示数据')],
      },
      {
        key: 'leverage',
        name: '杠杆',
        score: 61,
        scoreBasis: '60日分位',
        state: riskStateFromScore(61),
        validation: 'observation',
        headline: '两融余额 1.92 万亿 · 20日 +0.8%',
        detail: '演示快照：回测方向反向，只描述杠杆位置。',
        asOf,
        source: '演示数据',
        subSignals: [demoSig('margin-balance', '两融余额', 1.92, '万亿元', 61, asOf, '演示数据')],
      },
      {
        key: 'crowding',
        name: '拥挤',
        score: 44,
        scoreBasis: '日内合成分',
        state: riskStateFromScore(44),
        validation: 'not_backtestable',
        headline: `涨停 ${breadth.limitUp} 家 · 最高 ${breadth.maxBoard} 连板 · 封板率 68%`,
        detail: '演示快照：拥挤度尚未回测，不等同于下跌风险。',
        asOf,
        source: '演示数据',
        subSignals: [
          demoSig('limit-up-share', '涨停占比', 0.8, '%', null, asOf, '演示数据'),
          demoSig('max-board', '最高连板', breadth.maxBoard, '板', null, asOf, '演示数据'),
        ],
      },
    ];
    const observations: RiskObservation[] = [
      {
        key: 'pcr',
        name: '期权 PCR（IO）',
        score: 55,
        scoreBasis: '252日分位',
        state: riskStateFromScore(55),
        validation: 'observation',
        headline: 'IO PCR(V) 0.78 · PCR(OI) 0.69',
        detail: '演示快照：样本内通过、跨品种样本外未通过，只观察。',
        asOf,
        source: '演示数据 · 中金所口径',
        subSignals: [demoSig('pcr-v', 'PCR（成交量）', 0.78, '', 55, asOf, '演示数据')],
      },
      {
        key: 'credit',
        name: '信用利差',
        score: 62,
        scoreBasis: '252日分位',
        state: riskStateFromScore(62),
        validation: 'observation',
        headline: 'AAA 10Y − 国债 10Y 47.4bp',
        detail: '演示快照：2011-2026 回测无增量，只观察。',
        asOf,
        source: '演示数据 · 中债口径',
        subSignals: [demoSig('credit-spread', '信用利差', 47.4, 'bp', 62, asOf, '演示数据')],
      },
    ];
    return {
      version: RISK_MODEL_VERSION,
      generatedAt: new Date().toISOString(),
      session: overview.session,
      sessionLabel: overview.sessionLabel,
      state: 'calm',
      stateLabel: RISK_STATE_LABEL.calm,
      summary: '演示快照：高位轴 0 个，整体压力偏低；请以实时接口为准。',
      overview: '演示快照：六轴均未进入高位，压力段未触发，整体压力偏低、处于平静状态。',
      focus: ['演示快照：数据为本地确定性快照，不作为风险判断依据'],
      coverage: { available: 6, total: 6, missing: [] },
      highAxes: [],
      axes,
      observations,
      episode: {
        level: 'none',
        title: '未触发段式压力',
        detail: '演示快照：六轴没有形成压力组合。',
        triggers: ['波动分位 58（≥80 关注）', '高位轴 0/6（≥3 触发）'],
        release: ['波动分位 < 70 且 广度合成分 < 60，连续 2 个交易日'],
        confirmedDays: 0,
      },
      caveats: RISK_CAVEATS,
      history: [],
      source: { provider: '演示数据', mode: 'demo', asOf, note: '本地确定性快照，非实时行情' },
    };
  }

  async getFutures(): Promise<FuturesPayload> {
    const overview = buildMockDataset().overview;
    const tradeDate = overview.asOf.slice(0, 10);
    const seeds: Record<
      FuturesProductKey,
      { contract: string; last: number; changePct: number; oi: number; oiChange: number; volume: number; longOi: number; shortOi: number; basisPct: number }
    > = {
      IF: { contract: 'IF2612', last: 4075, changePct: 5.85, oi: 191400, oiChange: 26347, volume: 159665, longOi: 118400, shortOi: 131200, basisPct: 0.62 },
      IH: { contract: 'IH2612', last: 2836.4, changePct: 4.43, oi: 75308, oiChange: 11178, volume: 73107, longOi: 46800, shortOi: 52300, basisPct: 0.57 },
      IC: { contract: 'IC2612', last: 6325.2, changePct: 9.0, oi: 188297, oiChange: 12850, volume: 187725, longOi: 121600, shortOi: 135900, basisPct: -0.71 },
      IM: { contract: 'IM2612', last: 5959, changePct: 8.98, oi: 317815, oiChange: -5067, volume: 323013, longOi: 198400, shortOi: 219700, basisPct: -2.63 },
    };

    const dates: string[] = [];
    for (let back = 0; dates.length < 20; back += 1) {
      const day = new Date(Date.now() - back * 86_400_000);
      const stamp = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(day);
      const weekday = new Date(`${stamp}T00:00:00+08:00`).getUTCDay();
      if (weekday !== 0 && weekday !== 6) dates.push(stamp);
    }
    dates.reverse();

    const products: FuturesProduct[] = FUTURES_PRODUCT_KEYS.map((key, index) => {
      const meta = FUTURES_PRODUCT_META[key];
      const seed = seeds[key];
      const netShort = seed.shortOi - seed.longOi;
      const trend: FuturesTrendPoint[] = dates.map((date, dayIndex) => {
        const drift = (dayIndex - dates.length + 1) * (index % 2 === 0 ? 220 : -180);
        const basisDrift = (dayIndex - dates.length + 1) * 0.03;
        return {
          date,
          contract: seed.contract,
          longOi: seed.longOi + drift,
          shortOi: seed.shortOi - Math.round(drift * 0.6),
          netShort: netShort - Math.round(drift * 1.6),
          openInterest: seed.oi + drift * 3,
          volume: seed.volume + drift,
          basisPct: Math.round((seed.basisPct + basisDrift) * 100) / 100,
        };
      });

      return {
        key,
        name: meta.name,
        spotCode: meta.spotCode,
        spotName: meta.spotName,
        quote: {
          contract: seed.contract,
          last: seed.last,
          prevClose: Math.round((seed.last / (1 + seed.changePct / 100)) * 100) / 100,
          changePct: seed.changePct,
          volume: seed.volume,
          openInterest: seed.oi,
          oiChange: seed.oiChange,
          quoteDate: tradeDate,
          quoteTime: '15:00:00',
          live: false,
        },
        position: {
          date: tradeDate,
          contract: seed.contract,
          longOi: seed.longOi,
          shortOi: seed.shortOi,
          netShort,
          longChange: 3200 + index * 900,
          shortChange: 5400 + index * 1200,
          netShortChange: 2200 + index * 300,
          longShortRatio: Math.round((seed.longOi / seed.shortOi) * 1000) / 1000,
        },
        basis: {
          spot: Math.round((seed.last / (1 + seed.basisPct / 100)) * 100) / 100,
          future: seed.last,
          basis: Math.round((seed.last - seed.last / (1 + seed.basisPct / 100)) * 100) / 100,
          basisPct: seed.basisPct,
          annualizedPct: Math.round(seed.basisPct * (365 / 20) * 100) / 100,
          daysToExpiry: 20,
          asOf: tradeDate,
        },
        trend,
        seats: {
          contract: seed.contract,
          long: [
            { rank: 1, member: '国泰君安(代客)', oi: 30833, change: 6076 },
            { rank: 2, member: '中信期货(代客)', oi: 28506, change: 8419 },
            { rank: 3, member: '银河期货(代客)', oi: 9248, change: 602 },
          ],
          short: [
            { rank: 1, member: '中信期货(代客)', oi: 37081, change: 7186 },
            { rank: 2, member: '国泰君安(代客)', oi: 22065, change: 5254 },
            { rank: 3, member: '华泰期货(代客)', oi: 17114, change: -597 },
          ],
        },
      };
    });

    return {
      version: FUTURES_MODEL_VERSION,
      generatedAt: new Date().toISOString(),
      tradeDate,
      products,
      contracts: products.map((product) => ({
        contract: product.quote.contract,
        product: product.key,
        productName: product.name,
        month: product.quote.contract.slice(2, 4) + '/' + product.quote.contract.slice(4),
        main: true,
        last: product.quote.last ?? 0,
        changePct: product.quote.changePct,
        volume: product.quote.volume ?? 0,
        openInterest: product.quote.openInterest ?? 0,
        oiChange: product.quote.oiChange,
        basisPct: product.basis?.basisPct ?? null,
        annualizedPct: product.basis?.annualizedPct ?? null,
        daysToExpiry: product.basis?.daysToExpiry ?? null,
      })),
      history: {
        requestedDays: 20,
        availableDays: dates.length,
        backfilling: false,
        note: '演示快照：会员持仓与趋势为确定性样例，非实时披露',
      },
      caveats: FUTURES_CAVEATS,
      source: { provider: '演示数据', mode: 'demo', asOf: overview.asOf, note: '本地确定性快照，非实时行情' },
    };
  }

  async search(keyword: string) {
    const q = keyword.trim().toLowerCase();
    if (!q) return buildMockDataset().search.slice(0, 8);
    return buildMockDataset()
      .search.filter((item) => `${item.label} ${item.sub}`.toLowerCase().includes(q))
      .slice(0, 12);
  }
}
