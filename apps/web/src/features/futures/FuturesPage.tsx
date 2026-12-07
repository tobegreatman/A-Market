import { useEffect, useState } from 'react';
import {
  FUTURES_PRODUCT_KEYS,
  FUTURES_PRODUCT_META,
  type FuturesContractRow,
  type FuturesPayload,
  type FuturesProduct,
  type FuturesProductKey,
  type FuturesSeat,
  type FuturesTrendPoint,
} from '@am/contracts';
import { api } from '../../lib/api';
import { useAsync } from '../../lib/hooks';
import { cx, fmt, signed } from '../../lib/format';
import { Panel } from '../../components/Panel';
import { PageHeader } from '../../components/PageHeader';
import { PageFoot } from '../../components/PageFoot';
import { RefreshIcon } from '../../components/Icons';

/* ------------------------------- 格式化 ------------------------------- */

function wan(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return (value / 10000).toFixed(digits);
}

function signedWan(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : '-'}${Math.abs(value / 10000).toFixed(digits)} 万手`;
}

function isNum(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 名义金额：手数 × 主力价 × 合约乘数，单位元 */
function signedYi(value: number): string {
  return `${value >= 0 ? '+' : '-'}${fmt(Math.abs(value) / 1e8, 0)}`;
}

function basisTone(value: number | null): string {
  if (value === null) return '';
  if (value > 0) return 'text-up';
  if (value < 0) return 'text-down';
  return '';
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** 品种色只用于区分曲线，不承载涨跌语义 */
const PRODUCT_COLOR: Record<FuturesProductKey, string> = {
  IF: 'var(--brass)',
  IH: 'var(--clay)',
  IC: 'var(--steel)',
  IM: 'var(--down)',
};

/* ------------------------------- 迷你趋势 ------------------------------- */

function Sparkline({ points, color }: { points: FuturesTrendPoint[]; color: string }) {
  const values = points.map((point) => point.netShort).filter(isNum);
  if (values.length < 2) return <div className="fut-spark-empty" />;

  const width = 92;
  const height = 32;
  const pad = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (index: number) => pad + (index / (values.length - 1)) * (width - pad * 2);
  const y = (value: number) => height - pad - ((value - min) / span) * (height - pad * 2);
  const line = values.map((value, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(value).toFixed(1)}`).join('');
  const area = `${line}L${x(values.length - 1).toFixed(1)},${height}L${x(0).toFixed(1)},${height}Z`;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="fut-spark" aria-hidden="true">
      <path d={area} className="fut-spark-area" style={{ fill: color }} />
      <path d={line} className="fut-spark-line" style={{ stroke: color }} />
      <circle cx={x(values.length - 1)} cy={y(values[values.length - 1])} r={1.8} style={{ fill: color }} />
    </svg>
  );
}

/* ------------------------------- 单日速览卡 ------------------------------- */

function ProductTile({ product }: { product: FuturesProduct }) {
  const color = PRODUCT_COLOR[product.key];
  const net = product.position?.netShort ?? null;
  const netChange = product.position?.netShortChange ?? null;
  const basisPct = product.basis?.basisPct ?? null;
  const quote = product.quote;

  return (
    <article className="fut-tile" style={{ borderTopColor: color }}>
      <div className="fut-tile-head">
        <span className="fut-tile-key" style={{ color }}>
          {product.key}
        </span>
        <span className="fut-tile-name">{product.name}</span>
        <span className="fut-tile-contract">{quote.contract}</span>
        <span className="fut-tile-quote">
          {quote.last === null ? '—' : fmt(quote.last, 2)}
          <em className={cx(quote.changePct !== null && (quote.changePct >= 0 ? 'text-up' : 'text-down'))}>
            {quote.changePct === null ? '—' : `${signed(quote.changePct, 2)}%`}
          </em>
        </span>
      </div>

      <div className="fut-tile-main">
        <div className="fut-tile-net">
          <span className="label">前20净空</span>
          <b className={net !== null && net > 0 ? 'fut-net-short' : 'fut-net-long'}>{signedWan(net)}</b>
          <span className="fut-tile-delta">日增 {signedWan(netChange)}</span>
        </div>
        <div className="fut-spark-wrap" title="近20个交易日净空存量">
          <span className="fut-spark-cap">20日</span>
          <Sparkline points={product.trend.slice(-20)} color={color} />
        </div>
      </div>

      <div className="fut-tile-sub">
        <span>
          基差 <b className={basisTone(basisPct)}>{basisPct === null ? '—' : `${signed(basisPct, 2)}%`}</b>
        </span>
        <span>
          持仓 <b>{wan(quote.openInterest, 1)}万</b>{' '}
          <em className={cx(quote.oiChange !== null && (quote.oiChange >= 0 ? 'text-up' : 'text-down'))}>
            {quote.oiChange === null ? '—' : signed(quote.oiChange, 0)}
          </em>
        </span>
        <span>
          多空比 <b>{product.position?.longShortRatio ?? '—'}</b>
        </span>
        <span className={cx('fut-tile-session', quote.live && 'live')}>{quote.live ? '盘中' : '收盘'}</span>
      </div>
    </article>
  );
}

/* ------------------------------- 总体汇总 ------------------------------- */

function PositionSummary({ data, onRefresh }: { data: FuturesPayload; onRefresh: () => void }) {
  let long = 0;
  let short = 0;
  let netChange = 0;
  let count = 0;
  let increase = 0;
  let decrease = 0;

  for (const item of data.products) {
    const price = item.quote.last;
    const position = item.position;
    if (
      !position ||
      price === null ||
      price <= 0 ||
      position.longOi === null ||
      position.shortOi === null ||
      position.netShortChange === null
    ) {
      continue;
    }
    const multiplier = FUTURES_PRODUCT_META[item.key].multiplier;
    long += position.longOi * price * multiplier;
    short += position.shortOi * price * multiplier;
    netChange += position.netShortChange * price * multiplier;
    count += 1;
    if (position.netShortChange > 0) increase += 1;
    else if (position.netShortChange < 0) decrease += 1;
  }

  const net = short - long;
  const netRatio = short > 0 ? (net / short) * 100 : null;
  const netShortCount = data.products.filter((item) => (item.position?.netShort ?? 0) > 0).length;
  const basisMedian = median(
    data.products
      .map((item) => item.basis?.basisPct)
      .filter(isNum),
  );
  const positionDates = [...new Set(data.products.map((item) => item.position?.date).filter(Boolean))];
  const lagging = positionDates.some((date) => date !== data.tradeDate);

  return (
    <section className="fut-aggregate">
      <div className="fut-aggregate-head">
        <span className="fut-aggregate-title">前20席位合计</span>
        <span className="fut-aggregate-unit">名义金额</span>
        <span className="fut-aggregate-meta">
          数据日 <b>{data.tradeDate ?? '—'}</b> · 样本 <b>{data.history.availableDays}/{data.history.requestedDays}</b> · 基差中位{' '}
          <b className={basisTone(basisMedian)}>{basisMedian === null ? '—' : `${signed(basisMedian, 2)}%`}</b>
          {lagging && (
            <>
              {' '}· 会员持仓 <b>{positionDates.join(' / ')}</b>
            </>
          )}
        </span>
        <button type="button" className="btn icon" onClick={onRefresh} title="刷新期指读数" aria-label="刷新期指读数">
          <RefreshIcon size={13} />
        </button>
      </div>

      <div className="fut-aggregate-body">
        <div className="fut-agg-metric">
          <span className="label">多单</span>
          <b>{count > 0 ? fmt(long / 1e8, 0) : '—'}</b>
          <span className="note">亿元 · {count} 品种合计</span>
        </div>
        <div className="fut-agg-metric">
          <span className="label">空单</span>
          <b>{count > 0 ? fmt(short / 1e8, 0) : '—'}</b>
          <span className="note">亿元 · 前20席位</span>
        </div>
        <div className="fut-agg-metric primary">
          <span className="label">净空</span>
          <b className={net >= 0 ? 'fut-net-short' : 'fut-net-long'}>{count > 0 ? signedYi(net) : '—'}</b>
          <span className="note">
            亿元{netRatio === null ? '' : ` · 净空/空单 ${signed(netRatio, 1)}%`}
          </span>
        </div>
        <div className="fut-agg-metric">
          <span className="label">净空日增</span>
          <b className={netChange >= 0 ? 'fut-net-short' : 'fut-net-long'}>{count > 0 ? signedYi(netChange) : '—'}</b>
          <span className="note">亿元 · 按当前价估算</span>
        </div>
        <div className="fut-agg-metric">
          <span className="label">净空品种</span>
          <b>
            {netShortCount}
            <span className="fut-agg-den"> / 4</span>
          </b>
          <span className="note">
            加空 {increase} · 减空 {decrease}
          </span>
        </div>
      </div>

      <p className="fut-aggregate-foot">
        名义金额按「前20持仓手数 × 主力合约价 × 合约乘数」换算，四品种可加总；它不是全市场持仓，也不代表会员真实盈亏。
      </p>
    </section>
  );
}

/* ------------------------------- 明细 ------------------------------- */

function ProductTabs({
  active,
  onChange,
}: {
  active: FuturesProductKey;
  onChange: (key: FuturesProductKey) => void;
}) {
  return (
    <div className="fut-tabs" role="group" aria-label="选择品种">
      {FUTURES_PRODUCT_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          className={cx('fut-tab', active === key && 'active')}
          onClick={() => onChange(key)}
        >
          {key}
        </button>
      ))}
    </div>
  );
}

function ContractTable({ rows }: { rows: FuturesContractRow[] }) {
  return (
    <div className="tbl-wrap" style={{ maxHeight: 380 }}>
      <table className="tbl fut-contract-tbl">
        <thead>
          <tr>
            <th>品种</th>
            <th>合约</th>
            <th>最新</th>
            <th>涨跌</th>
            <th>成交量</th>
            <th>持仓量</th>
            <th>持仓变化</th>
            <th>基差率</th>
            <th>年化</th>
            <th>距到期</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.contract} className={row.main ? 'is-main' : undefined}>
              <td>
                <span className="fut-chip">{row.product}</span>
                {row.productName}
              </td>
              <td className="num">{row.contract}</td>
              <td className="num">{fmt(row.last, 2)}</td>
              <td className={cx('num', row.changePct !== null && (row.changePct >= 0 ? 'text-up' : 'text-down'))}>
                {row.changePct === null ? '—' : `${signed(row.changePct, 2)}%`}
              </td>
              <td className="num">{fmt(row.volume, 0)}</td>
              <td className="num">{fmt(row.openInterest, 0)}</td>
              <td className={cx('num', row.oiChange !== null && (row.oiChange >= 0 ? 'text-up' : 'text-down'))}>
                {row.oiChange === null ? '—' : signed(row.oiChange, 0)}
              </td>
              <td className={cx('num', basisTone(row.basisPct))}>
                {row.basisPct === null ? '—' : `${signed(row.basisPct, 2)}%`}
              </td>
              <td className="num">{row.annualizedPct === null ? '—' : `${signed(row.annualizedPct, 2)}%`}</td>
              <td className="num">{row.daysToExpiry === null ? '—' : `${row.daysToExpiry} 天`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SeatTable({ title, side, seats }: { title: string; side: 'long' | 'short'; seats: FuturesSeat[] }) {
  return (
    <div className="fut-seat">
      <div className={cx('fut-seat-head', side)}>
        <span>{title}</span>
        <span className="fut-seat-count">TOP {seats.length}</span>
      </div>
      {seats.length === 0 ? (
        <div className="fut-empty">该榜单暂无数据</div>
      ) : (
        <div className="tbl-wrap">
          <table className="tbl fut-seat-tbl">
            <thead>
              <tr>
                <th>#</th>
                <th>会员</th>
                <th>持仓</th>
                <th>增减</th>
              </tr>
            </thead>
            <tbody>
              {seats.map((seat) => {
                const bullish = side === 'long' ? seat.change > 0 : seat.change < 0;
                const bearish = side === 'long' ? seat.change < 0 : seat.change > 0;
                return (
                  <tr key={`${seat.rank}-${seat.member}`}>
                    <td className="num">{seat.rank}</td>
                    <td className="fut-seat-member">{seat.member}</td>
                    <td className="num">{fmt(seat.oi, 0)}</td>
                    <td className={cx('num', bullish && 'text-up', bearish && 'text-down')}>{signed(seat.change, 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ------------------------------- 页面框架 ------------------------------- */

function LoadingPage() {
  return (
    <div className="page">
      <PageHeader
        serial="06"
        kicker="INDEX FUTURES / 期指"
        title="股指期货多空持仓"
        deck="四品种前20会员多空与基差速览。日终披露口径，不做多空预测。"
      />
      <div className="fut-summary-grid">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="skeleton" style={{ height: 150 }} />
        ))}
      </div>
    </div>
  );
}

function ErrorPage({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="page">
      <PageHeader
        serial="06"
        kicker="INDEX FUTURES / 期指"
        title="股指期货多空持仓"
        deck="四品种前20会员多空与基差速览。日终披露口径，不做多空预测。"
      />
      <div className="grid">
        <Panel idx="01" title="期指数据暂不可用" className="span-12" bodyClass="center">
          <div className="error-state">
            <p className="error-note">{message}</p>
            <button type="button" className="btn" onClick={retry}>
              <RefreshIcon size={13} />
              重新获取
            </button>
          </div>
        </Panel>
      </div>
    </div>
  );
}

/* ------------------------------- 主页面 ------------------------------- */

export function FuturesPage() {
  const { data, error, reload } = useAsync(() => api.futures(), []);
  const [detail, setDetail] = useState<'contracts' | 'seats'>('contracts');
  const [active, setActive] = useState<FuturesProductKey>('IF');

  const backfilling = data?.history.backfilling ?? false;
  const hasLive = data?.products.some((product) => product.quote.live) ?? false;

  useEffect(() => {
    if (!backfilling) return;
    const timer = window.setTimeout(reload, 25_000);
    return () => window.clearTimeout(timer);
  }, [backfilling, data?.generatedAt, reload]);

  useEffect(() => {
    if (!hasLive) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) reload();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasLive, reload]);

  if (error) return <ErrorPage message={error.message} retry={reload} />;
  if (!data) return <LoadingPage />;

  const product = data.products.find((item) => item.key === active) ?? data.products[0];

  return (
    <div className="page">
      <PageHeader
        serial="06"
        kicker="INDEX FUTURES / 期指"
        title="股指期货多空持仓"
        deck="四品种前20会员多空与基差速览。会员持仓为日终披露，盘中报价只更新价格与总持仓。"
        asOf={data.generatedAt}
        source={data.source}
        note="只描述持仓结构 · 不合成多空信号"
      />

      {data.source.mode === 'demo' && (
        <div className="data-alert" role="alert">
          <span className="data-alert-tag">演示数据</span>
          <span>{data.source.note ?? '实时期指数据不可用，当前展示本地演示快照。'}</span>
        </div>
      )}

      {data.history.backfilling && (
        <div className="data-alert" role="status">
          <span className="data-alert-tag">回填中</span>
          <span>{data.history.note}。页面会在约 25 秒后自动刷新。</span>
        </div>
      )}

      <PositionSummary data={data} onRefresh={reload} />

      <div className="grid">
        <Panel
          idx="01"
          title="四品种速览"
          sub="DAILY SNAPSHOT"
          className="span-12"
          bodyClass="tight"
        >
          <div className="fut-summary-grid">
            {data.products.map((item) => (
              <ProductTile key={item.key} product={item} />
            ))}
          </div>
        </Panel>
      </div>

      <details className="fut-details">
        <summary className="fut-details-summary">
          <span className="fut-details-idx">02</span>
          <span className="fut-details-title">合约矩阵与席位明细</span>
          <span className="fut-details-sub">{data.contracts.length} 个合约 · 前20席位</span>
          <span className="fut-details-toggle" aria-hidden="true" />
        </summary>
        <div className="fut-details-body">
          <div className="fut-detail-tabs">
            <button
              type="button"
              className={cx('fut-tab', detail === 'contracts' && 'active')}
              onClick={() => setDetail('contracts')}
            >
              合约矩阵
            </button>
            <button
              type="button"
              className={cx('fut-tab', detail === 'seats' && 'active')}
              onClick={() => setDetail('seats')}
            >
              席位明细
            </button>
          </div>

          {detail === 'contracts' ? (
            <ContractTable rows={data.contracts} />
          ) : (
            <div className="fut-details-seats">
              <div className="fut-details-seats-head">
                <ProductTabs active={product.key} onChange={setActive} />
                <span className="panel-note">
                  {product.seats ? `${product.seats.contract} · 持仓 ${product.position?.date ?? '—'}` : '席位暂不可用'}
                </span>
              </div>
              {product.seats ? (
                <div className="fut-seat-grid">
                  <SeatTable title="多头榜 · 持买单量" side="long" seats={product.seats.long} />
                  <SeatTable title="空头榜 · 持卖单量" side="short" seats={product.seats.short} />
                </div>
              ) : (
                <div className="fut-empty">中金所席位文件暂不可用，本次不展示席位明细。</div>
              )}
            </div>
          )}

          <p className="fut-chart-note">
            合约涨跌按昨结算；年化基差 = 基差率 × 365 / 距到期天数，仅用于跨月比较。会员持仓为日终披露，榜单成员每日可能变化。
          </p>
        </div>
      </details>

      <PageFoot source={data.source.provider} />
    </div>
  );
}
