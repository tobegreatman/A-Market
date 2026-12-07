import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  DistributionBucket,
  IndexQuote,
  IntradayPoint,
  SectorSnapshot,
  SentimentReading,
  SessionState,
} from '@am/contracts';
import { api } from '../../lib/api';
import { useAsync, useSize } from '../../lib/hooks';
import {
  areaPath,
  clamp,
  smoothPath,
  squarify,
  ticksBetween,
} from '../../lib/geometry';
import { cx, compactMoney, dateLabel, fmt, pct, percentOf, signed, toneOf } from '../../lib/format';
import { Panel } from '../../components/Panel';
import { PageHeader } from '../../components/PageHeader';
import { PageFoot } from '../../components/PageFoot';
import { Sparkline } from '../../components/Sparkline';
import { Delta } from '../../components/Delta';
import { Meter } from '../../components/Meter';
import { ArrowUpRight } from '../../components/Icons';

const SESSION_NOTE: Record<SessionState, string> = {
  pre: '集合竞价',
  open: '盘中',
  break: '午间休市',
  closed: '15:00 收盘',
};

/** 连板梯队每档默认展示的个股数，超出部分收起 */
const LADDER_STOCKS_VISIBLE = 6;

/* --------------------------------- 指数卡 -------------------------------- */

function IndexCard({ quote, active }: { quote: IndexQuote; active?: boolean }) {
  const tone = toneOf(quote.changePct);
  return (
    <div className={cx('index-card', active && 'active')}>
      <div className="index-top">
        <span className="index-name">{quote.name}</span>
        <span className="index-code">{quote.code}</span>
      </div>
      <div className="index-value display">{fmt(quote.value)}</div>
      <div className="index-delta-row">
        <Delta value={quote.changePct} />
        <span className={cx('index-change num', `text-${tone}`)}>{signed(quote.change)}</span>
      </div>
      <Sparkline data={quote.spark} height={56} tone={tone === 'flat' ? 'flat' : tone} />
      <div className="index-foot">
        <span>成交 {fmt(quote.amount, 1)} 亿</span>
        <span>昨收 {fmt(quote.prevClose)}</span>
      </div>
    </div>
  );
}

/* -------------------------------- 分时图 -------------------------------- */

const SESSION_OPEN = 9 * 60 + 30;
const MORNING_CLOSE = 11 * 60 + 30;
const AFTERNOON_OPEN = 13 * 60;
const SESSION_MINUTES = 240;

/** "HH:mm" → 当日分钟数 */
function minuteOfDay(time: string): number {
  const [hh, mm] = time.split(':').map(Number);
  return (Number.isFinite(hh) ? hh : 0) * 60 + (Number.isFinite(mm) ? mm : 0);
}

/** 交易分钟：09:30-11:30 与 13:00-15:00 连续编号（午休不占宽度） */
function tradingMinute(minute: number): number {
  if (minute <= MORNING_CLOSE) return minute - SESSION_OPEN;
  return MORNING_CLOSE - SESSION_OPEN + Math.max(0, minute - AFTERNOON_OPEN);
}

function IntradayChart({ points, prevClose }: { points: IntradayPoint[]; prevClose: number }) {
  const { ref, width } = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const uid = useId().replace(/:/g, '');
  const height = 272;
  const padL = 4;
  const padR = 52;
  const priceTop = 10;
  const priceH = 196;
  const volTop = 224;
  const volH = 32;

  const chart = useMemo(() => {
    if (!width || points.length < 2) return null;
    const values = points.flatMap((p) => [p.price, p.avg]).concat(prevClose);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const pad = (max - min) * 0.12 || 1;
    const yMin = min - pad;
    const yMax = max + pad;
    const innerW = width - padL - padR;
    const xOfMinute = (minute: number) =>
      padL + (clamp(tradingMinute(minute), 0, SESSION_MINUTES) / SESSION_MINUTES) * innerW;
    const x = (i: number) => xOfMinute(minuteOfDay(points[i].t));
    const y = (v: number) => priceTop + (1 - (v - yMin) / (yMax - yMin)) * priceH;
    const maxVol = Math.max(1, ...points.map((p) => p.volume));
    // 柱宽按全天 240 个交易分钟固定分配；盘中数据点不足时若按点数均分，
    // 单根柱会被拉宽到数十像素并互相覆盖，形成阶梯状色块。
    const barW = Math.max(1, innerW / SESSION_MINUTES - 0.4);
    const pts = points.map((p, i) => ({ x: x(i), y: y(p.price) }));
    const avgPts = points.map((p, i) => ({ x: x(i), y: y(p.avg) }));
    // 午休处断开折线与面积，避免 11:30→13:00 被画成一段假行情
    const lunchIdx = points.findIndex((p) => minuteOfDay(p.t) >= AFTERNOON_OPEN);
    const splitAt = lunchIdx > 0 && lunchIdx < points.length ? lunchIdx : points.length;
    const segments = [pts.slice(0, splitAt), pts.slice(splitAt)].filter((segment) => segment.length > 0);
    const avgSegments = [avgPts.slice(0, splitAt), avgPts.slice(splitAt)].filter((segment) => segment.length > 0);
    const joinSegments = (list: typeof segments, build: (segment: typeof segments[number]) => string) =>
      list.map(build).join(' ');
    return {
      yMin,
      yMax,
      x,
      y,
      innerW,
      barW,
      pts,
      avgPts,
      priceLine: joinSegments(segments, (segment) => smoothPath(segment, 0.12)),
      avgLine: joinSegments(avgSegments, (segment) => smoothPath(segment, 0.12)),
      area: joinSegments(segments, (segment) => areaPath(segment, priceTop + priceH)),
      baselineY: y(prevClose),
      ticks: ticksBetween(yMin, yMax, 4),
      maxVol,
      hasLunch: splitAt < points.length,
      lunchX: xOfMinute(MORNING_CLOSE),
      timeTicks: [
        { label: '09:30', x: xOfMinute(SESSION_OPEN), anchor: 'start' as const },
        { label: '10:30', x: xOfMinute(SESSION_OPEN + 60), anchor: 'middle' as const },
        { label: '11:30/13:00', x: xOfMinute(MORNING_CLOSE), anchor: 'middle' as const },
        { label: '14:00', x: xOfMinute(AFTERNOON_OPEN + 60), anchor: 'middle' as const },
        { label: '15:00', x: xOfMinute(15 * 60), anchor: 'end' as const },
      ],
    };
  }, [width, points, prevClose]);

  if (!chart) return <div ref={ref} className="chart-frame" style={{ height }} />;

  const latest = points[points.length - 1];
  const latestTone = toneOf(latest.price - prevClose);
  const lineColor = latestTone === 'down' ? 'var(--down)' : latestTone === 'up' ? 'var(--up)' : 'var(--text-3)';
  const lastPoint = chart.pts[chart.pts.length - 1];
  const hoverPoint = hover ? points[hover.i] : null;

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    // 按已绘制的分钟坐标就近吸附：盘中数据未铺满全天、或跨越午休时，
    // 用「点数均分全宽」换算会与折线实际位置错位。
    let nearest = 0;
    let nearestDist = Number.POSITIVE_INFINITY;
    chart.pts.forEach((point, index) => {
      const dist = Math.abs(point.x - localX);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = index;
      }
    });
    setHover({ i: nearest, x: chart.pts[nearest].x, y: chart.pts[nearest].y });
  };

  return (
    <div ref={ref} className="chart-frame" style={{ height }}>
      {width > 0 && (
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          role="img"
          aria-label="上证指数分时图"
        >
          <defs>
            <linearGradient id={`intraday-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={lineColor} stopOpacity="0.28" />
              <stop offset="100%" stopColor={lineColor} stopOpacity="0" />
            </linearGradient>
          </defs>

          {chart.ticks.map((tick) => {
            const yy = chart.y(tick);
            return (
              <g key={tick}>
                <line x1={padL} x2={width - padR} y1={yy} y2={yy} className="grid-line" />
                <text x={width - padR + 6} y={yy + 3} className="axis-label">
                  {fmt(tick, 0)}
                </text>
              </g>
            );
          })}

          <line
            x1={padL}
            x2={width - padR}
            y1={chart.baselineY}
            y2={chart.baselineY}
            className="grid-line dashed"
            stroke="rgba(var(--brass-rgb),.34)"
          />
          <text x={padL + 4} y={chart.baselineY - 5} className="axis-label" fill="var(--brass)">
            昨收 {fmt(prevClose, 2)}
          </text>

          {chart.hasLunch && (
            <line
              x1={chart.lunchX}
              x2={chart.lunchX}
              y1={priceTop}
              y2={volTop + volH}
              className="grid-line dashed"
            />
          )}

          <path d={chart.area} fill={`url(#intraday-${uid})`} />
          <path d={chart.avgLine} fill="none" stroke="var(--brass)" strokeWidth="1" strokeDasharray="3 4" opacity="0.75" />
          <path d={chart.priceLine} fill="none" stroke={lineColor} strokeWidth="1.5" strokeLinecap="round" />

          {points.map((p, i) => {
            const barH = Math.max(0.5, (p.volume / chart.maxVol) * volH);
            const up = i === 0 ? p.price >= prevClose : p.price >= points[i - 1].price;
            return (
              <rect
                key={p.t}
                x={chart.x(i) - chart.barW / 2}
                y={volTop + volH - barH}
                width={chart.barW}
                height={barH}
                fill={up ? 'var(--up)' : 'var(--down)'}
                opacity="0.42"
              />
            );
          })}

          {chart.timeTicks.map((tick) => (
            <text key={tick.label} x={tick.x} y={height - 4} className="axis-label" textAnchor={tick.anchor}>
              {tick.label}
            </text>
          ))}

          <circle cx={lastPoint.x} cy={lastPoint.y} r="2.6" fill={lineColor} />
          <circle cx={lastPoint.x} cy={lastPoint.y} r="6" fill="none" stroke={lineColor} opacity="0.28" />

          {hover && hoverPoint && (
            <g>
              <line x1={hover.x} x2={hover.x} y1={priceTop} y2={volTop + volH} stroke="rgba(var(--ink-rgb),.35)" strokeWidth="1" strokeDasharray="3 3" />
              <line x1={padL} x2={width - padR} y1={hover.y} y2={hover.y} stroke="rgba(var(--ink-rgb),.18)" strokeWidth="1" />
              <circle cx={hover.x} cy={hover.y} r="3.2" fill="var(--ink-0)" stroke="var(--brass)" strokeWidth="1.2" />
            </g>
          )}
        </svg>
      )}

      {hover && hoverPoint && (
        <div
          className={cx('chart-tip', hover.x > width / 2 ? 'side-left' : 'side-right')}
          style={{ left: hover.x, top: clamp(hover.y, 52, height - 54) }}
        >
          <div className="tip-title">{hoverPoint.t}</div>
          <div className="tip-row">
            <span>价格</span>
            <b>{fmt(hoverPoint.price)}</b>
          </div>
          <div className="tip-row">
            <span>均价</span>
            <b>{fmt(hoverPoint.avg)}</b>
          </div>
          <div className="tip-row">
            <span>涨跌</span>
            <b className={hoverPoint.price >= prevClose ? 'text-up' : 'text-down'}>
              {pct(((hoverPoint.price - prevClose) / prevClose) * 100)}
            </b>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------- 涨跌分布 ------------------------------- */

function DistributionChart({ data }: { data: DistributionBucket[] }) {
  const total = data.reduce((sum, item) => sum + item.count, 0);
  const max = Math.max(...data.map((item) => item.count));
  const upTotal = data
    .filter((item) => item.kind === 'up' || item.kind === 'limitUp')
    .reduce((sum, item) => sum + item.count, 0);
  const downTotal = data
    .filter((item) => item.kind === 'down' || item.kind === 'limitDown')
    .reduce((sum, item) => sum + item.count, 0);
  const flatTotal = data.filter((item) => item.kind === 'flat').reduce((sum, item) => sum + item.count, 0);
  return (
    <div className="distribution">
      <div className="dist-bars">
        {data.map((item, index) => {
          const negative = item.kind === 'down' || item.kind === 'limitDown';
          return (
            <div className="dist-col" key={item.label} title={`${item.label}：${item.count} 只`}>
              <span className="dist-count num">{item.count > max * 0.4 ? item.count : ''}</span>
              <div className="dist-track">
                <div
                  className={cx('dist-bar', item.tone)}
                  style={{ height: max > 0 ? `${(item.count / max) * 100}%` : 0 }}
                />
              </div>
              <span className={cx('dist-label', negative && 'dim')}>
                {[0, 2, 4, 6, 8, 10, 12].includes(index) ? item.label.replace('%', '') : ''}
              </span>
            </div>
          );
        })}
      </div>
      <div className="dist-foot">
        <span>
          上涨 <b className="text-up">{upTotal}</b>
        </span>
        <span>
          平盘 <b>{flatTotal}</b>
        </span>
        <span>
          下跌 <b className="text-down">{downTotal}</b>
        </span>
        <span className="dim">合计 {fmt(total, 0)} 只</span>
      </div>
    </div>
  );
}

/* -------------------------------- 情绪结构 ------------------------------- */

function percentileTone(percentile: number): 'up' | 'down' | 'brass' {
  if (percentile >= 60) return 'up';
  if (percentile <= 40) return 'down';
  return 'brass';
}

function SentimentBreakdown({ reading }: { reading: SentimentReading }) {
  return (
    <>
      <div className="sent-grid">
        {reading.factors.map((factor) => (
          <div
            className="sent-factor"
            key={factor.key}
            title={`${factor.formula} · ${reading.historyMode === 'synthetic' ? '模拟基准' : '真实历史'} P25–P75：${fmt(
              factor.historyP25,
              factor.digits,
            )}–${fmt(factor.historyP75, factor.digits)}${factor.unit} · 中位 ${fmt(
              factor.historyMedian,
              factor.digits,
            )}${factor.unit}${factor.available ? '' : ' · 数据暂缺'}`}
          >
            <div className="sent-factor-head">
              <span className="label">{factor.label}</span>
              <span className="panel-note">{Math.round(factor.weight * 100)}%</span>
            </div>
            <div className="sent-factor-value">
              {factor.available ? (
                <>
                  <span className="num">
                    {fmt(factor.value, factor.digits)}
                    <span className="sent-unit">{factor.unit}</span>
                  </span>
                  <span
                    className={cx(
                      'sent-rank',
                      factor.percentile >= 60 ? 'text-up' : factor.percentile <= 40 ? 'text-down' : 'dim',
                    )}
                  >
                    {factor.percentile} 分位
                  </span>
                </>
              ) : (
                <>
                  <span className="num">—</span>
                  <span className="sent-rank dim">暂缺</span>
                </>
              )}
            </div>
            <Meter value={factor.available ? factor.percentile : 0} tone={percentileTone(factor.percentile)} height={3} />
            <div className="sent-factor-foot">
              <span className="dim">
                中位 {fmt(factor.historyMedian, factor.digits)}
                {factor.unit}
              </span>
              <span className="dim">贡献 {factor.available ? factor.contribution : '—'}</span>
            </div>
            <span className="sent-formula">{factor.formula}</span>
          </div>
        ))}
      </div>
      <p className="sent-caveat">{reading.caveat}</p>
    </>
  );
}

/* -------------------------------- 行业热力 ------------------------------- */

type HeatSort = 'turnover' | 'changePct';

/** 涨幅模式只展示涨幅前 N 个行业，保证色块足够大、能显示名称与涨幅 */
const HEAT_RANK_LIMIT = 60;

function SectorHeatmap({ sectors, sortBy }: { sectors: SectorSnapshot[]; sortBy: HeatSort }) {
  const { ref, width } = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<{ sector: SectorSnapshot; x: number; y: number } | null>(null);
  const height = 408;

  // 排序或数据刷新后旧 tooltip 已不对应新位置，直接清掉
  useEffect(() => setHover(null), [sortBy, sectors]);

  const cells = useMemo(() => {
    if (!width) return [];
    if (sortBy === 'changePct') {
      const ranked = [...sectors]
        .sort((a, b) => b.changePct - a.changePct)
        .slice(0, HEAT_RANK_LIMIT)
        .map((s) => ({ ...s, value: 1 }));
      return squarify(ranked, { x: 0, y: 0, w: width, h: height });
    }
    const items = [...sectors]
      .sort((a, b) => b.turnover - a.turnover)
      .map((s) => ({ ...s, value: s.turnover }));
    return squarify(items, { x: 0, y: 0, w: width, h: height });
  }, [sectors, width, sortBy]);

  const color = (change: number) => {
    const strength = Math.min(Math.abs(change) / 3, 1);
    const rgb = change >= 0 ? 'var(--heat-up-rgb)' : 'var(--heat-down-rgb)';
    return `rgba(${rgb}, calc(var(--heat-base) + ${strength.toFixed(3)} * var(--heat-gain)))`;
  };

  return (
    <div ref={ref} className="heat-wrap" style={{ height }}>
      {width > 0 &&
        cells.map((cell) => {
          const compact = sortBy === 'changePct';
          const showName = compact ? cell.w > 34 && cell.h > 24 : cell.w > 42 && cell.h > 30;
          const showPct = compact ? cell.h > 56 && cell.w > 44 : cell.h > 56 && cell.w > 74;
          const showLeader = cell.h > 84 && cell.w > 104;
          return (
            <div
              key={cell.name}
              className="heat-cell"
              title={`${cell.name} ${pct(cell.changePct)} · 主力 ${signed(cell.netInflow, 1)} 亿 · 成交 ${fmt(cell.turnover, 0)} 亿`}
              style={{
                left: cell.x + 1,
                top: cell.y + 1,
                width: cell.w - 2,
                height: cell.h - 2,
                background: color(cell.changePct),
                borderColor: hover?.sector.name === cell.name ? 'var(--brass)' : 'var(--heat-gap)',
              }}
              onMouseMove={(event) => {
                const rect = ref.current?.getBoundingClientRect();
                if (!rect) return;
                setHover({ sector: cell, x: event.clientX - rect.left, y: event.clientY - rect.top });
              }}
              onMouseLeave={() => setHover(null)}
              role="img"
              aria-label={`${cell.name} ${pct(cell.changePct)}，主力净流入 ${signed(cell.netInflow, 1)} 亿`}
            >
              {showName && <span className="heat-name">{cell.name}</span>}
              {showPct && <span className="heat-pct num">{pct(cell.changePct)}</span>}
              {showLeader && <span className="heat-leader">{cell.leader}</span>}
            </div>
          );
        })}
      {hover && (
        <div className="chart-tip" style={{ left: clamp(hover.x, 90, width - 90), top: Math.max(hover.y, 112) }}>
          <div className="tip-title">
            {hover.sector.name} <span className="num">{pct(hover.sector.changePct)}</span>
          </div>
          <div className="tip-row">
            <span>主力净流入</span>
            <b className={hover.sector.netInflow >= 0 ? 'text-up' : 'text-down'}>
              {signed(hover.sector.netInflow, 1)} 亿
            </b>
          </div>
          <div className="tip-row">
            <span>成交额</span>
            <b>{fmt(hover.sector.turnover, 0)} 亿</b>
          </div>
          <div className="tip-row">
            <span>领涨</span>
            <b>
              {hover.sector.leader} {pct(hover.sector.leaderPct)}
            </b>
          </div>
        </div>
      )}
    </div>
  );
}

/* -------------------------------- 页面 -------------------------------- */

export function OverviewPage() {
  const { data, error, loading, reload } = useAsync(() => api.overview(), []);
  const [heatSort, setHeatSort] = useState<HeatSort>('turnover');
  const [expandedLevels, setExpandedLevels] = useState<string[]>([]);
  const session = data?.session;

  // 盘中 15s、其余 60s 自动刷新；页面不可见时暂停，避免停留在旧盘面。
  useEffect(() => {
    const active = session === 'open' || session === 'pre';
    const timer = window.setInterval(() => {
      if (!document.hidden) reload();
    }, active ? 15_000 : 60_000);
    const onVisible = () => {
      if (!document.hidden) reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [session, reload]);

  if (!data) {
    return (
      <div className="page">
        <PageHeader
          serial="01"
          kicker="MARKET TAPE / 盘面"
          title="盘面结构"
          deck="指数、宽度、资金与梯队——先用四条线确认今天是不是一个「可以做多」的日子。"
          timeText={error ? '数据源异常' : undefined}
        />
        {error ? (
          <div className="grid">
            <Panel title="盘面数据暂不可用" idx="01" className="span-12" bodyClass="center">
              <div className="error-state">
                <div className="error-note">{error.message}</div>
                <button type="button" className="btn primary" onClick={reload}>
                  重新加载
                </button>
              </div>
            </Panel>
          </div>
        ) : (
          <div className="grid">
            <Panel title="指数结构" idx="01" className="span-8" bodyClass="center" aside={loading ? '载入中' : ''}>
              <div className="skeleton" style={{ width: '100%', height: 238 }} />
            </Panel>
            <Panel title="市场宽度" idx="02" className="span-4" bodyClass="center">
              <div className="skeleton" style={{ width: '100%', height: 238 }} />
            </Panel>
          </div>
        )}
        <PageFoot source={error ? '行情服务暂不可用' : '正在接入数据'} />
      </div>
    );
  }

  const { breadth, sectors, indices } = data;
  const upRatio = percentOf(breadth.up, breadth.up + breadth.down + breadth.flat);
  const turnoverAvailable = breadth.turnoverBasis !== 'unavailable' && breadth.prevTurnover > 0;
  const turnoverChange = turnoverAvailable ? ((breadth.turnover - breadth.prevTurnover) / breadth.prevTurnover) * 100 : 0;
  // 盘中累计成交额不与昨日全天做同比，展示占昨日全天的进度
  const intradayCompare = data.session === 'open' || data.session === 'break';
  const turnoverProgress = turnoverAvailable ? (breadth.turnover / breadth.prevTurnover) * 100 : 0;
  const sealBase = breadth.limitUp + breadth.broken;
  const sealRate = sealBase > 0 ? (breadth.limitUp / sealBase) * 100 : 0;
  const hs300 = indices.find((i) => i.code === '000300') ?? indices[0];
  const emotionClass = breadth.temperature >= 80 ? 'chip--up' : breadth.temperature < 40 ? 'chip--down' : 'chip--brass';
  const inflowTop = [...sectors].sort((a, b) => b.netInflow - a.netInflow).slice(0, 4);
  const outflow = [...sectors].sort((a, b) => a.netInflow - b.netInflow).slice(0, 3);
  const maxFlow = Math.max(...sectors.map((s) => Math.abs(s.netInflow)));
  const intradayPoints = data.intraday.points;
  const hasIntraday = intradayPoints.length >= 2;
  const latest = hasIntraday ? intradayPoints[intradayPoints.length - 1] : null;
  const latestPrice = latest?.price ?? data.intraday.prevClose;
  const latestAvg = latest?.avg ?? data.intraday.prevClose;
  const latestTone = toneOf(latestPrice - data.intraday.prevClose);
  const amplitude = hasIntraday
    ? ((Math.max(...intradayPoints.map((p) => p.price)) - Math.min(...intradayPoints.map((p) => p.price))) / data.intraday.prevClose) * 100
    : 0;
  const totalStocks = data.distribution.reduce((sum, bucket) => sum + bucket.count, 0);
  // 日期与盘面 asOf 不同即展示的是上一交易日数据，必须显式标注
  const sameDay = (iso?: string) => Boolean(iso && dateLabel(iso) === dateLabel(data.asOf));
  const sectorBasisText =
    data.source.mode === 'demo'
      ? '申万一级行业（演示）'
      : data.sectorBasis === 'eastmoney'
        ? '东财行业'
        : data.sectorBasis === 'sina'
          ? '新浪行业（东财不可用 · 全单口径）'
          : '行业数据暂缺';
  const sectorSnapshotStale = Boolean(data.sectorAsOf && data.sectorBasis !== 'missing' && !sameDay(data.sectorAsOf));
  const intradayStale = Boolean(data.intraday.date && !sameDay(data.intraday.date));
  const poolStale = Boolean(breadth.poolDate && !sameDay(breadth.poolDate));

  return (
    <div className="page">
      <PageHeader
        serial="01"
        kicker="MARKET TAPE / 盘面"
        title="盘面结构"
        deck="指数、宽度、资金与梯队——先用四条线确认今天是不是一个「可以做多」的日子。结构比涨跌更重要。"
        asOf={data.asOf}
        source={data.source}
      />

      <div className="grid">
        <Panel
          idx="01"
          title="指数结构"
          sub="INDEX"
          className="span-8 panel--lead"
          bodyClass="flush"
          aside={<span className="panel-note">{SESSION_NOTE[data.session]}</span>}
          foot={
            <>
              <span>
                {hs300.name} {fmt(hs300.value)} · {pct(hs300.changePct)}
              </span>
              <span>
                上涨占比 <b className="text-up">{upRatio}%</b> · {intradayCompare ? '盘中成交进度' : '成交较昨日'}{' '}
                {turnoverAvailable ? (
                  intradayCompare ? (
                    <>
                      <b>{pct(turnoverProgress, 1)}</b>
                      <span className="dim"> 占昨日全天</span>
                      {breadth.turnoverEstimated && <span className="dim"> · 估算</span>}
                    </>
                  ) : (
                    <>
                      <b className={turnoverChange >= 0 ? 'text-up' : 'text-down'}>{pct(turnoverChange, 1)}</b>
                      {breadth.turnoverEstimated && <span className="dim"> 估算</span>}
                    </>
                  )
                ) : (
                  <b>暂缺</b>
                )}
              </span>
            </>
          }
        >
          <div className="index-grid">
            {indices.slice(0, 4).map((quote, index) => (
              <IndexCard key={quote.code} quote={quote} active={index === 0} />
            ))}
          </div>
        </Panel>

        <Panel
          idx="02"
          title="市场宽度"
          sub="BREADTH"
          className="span-4"
          bodyClass="tight"
          foot={
            <>
              <span>口径：沪深A股（不含北交所）</span>
              <span>涨停池/连板已按同一代码集过滤</span>
            </>
          }
        >
          <div className="breadth-hero">
            <div className="breadth-hero-left">
              <span className="label">涨跌比</span>
              <div className="breadth-ratio display">
                {breadth.down > 0 ? (breadth.up / breadth.down).toFixed(2) : '—'}
              </div>
            </div>
            <div className="breadth-hero-right">
              <span className={cx('chip', emotionClass)}>情绪{breadth.emotion}</span>
              <span className="panel-note">{upRatio >= 50 ? '上涨家数占优' : '下跌家数占优'}</span>
            </div>
          </div>

          <div className="breadth-bar" role="img" aria-label={`上涨 ${breadth.up} 家，平盘 ${breadth.flat} 家，下跌 ${breadth.down} 家`}>
            <span className="up" style={{ width: `${percentOf(breadth.up, breadth.up + breadth.down + breadth.flat)}%` }} />
            <span className="flat" style={{ width: `${percentOf(breadth.flat, breadth.up + breadth.down + breadth.flat)}%` }} />
            <span className="down" style={{ width: `${percentOf(breadth.down, breadth.up + breadth.down + breadth.flat)}%` }} />
          </div>
          <div className="breadth-bar-labels">
            <span className="text-up">涨 {breadth.up}</span>
            <span className="dim">平 {breadth.flat}</span>
            <span className="text-down">跌 {breadth.down}</span>
          </div>

          <div className="breadth-stats">
            <div>
              <span className="label">涨停</span>
              <span className="num text-up">{breadth.limitUp}</span>
            </div>
            <div>
              <span className="label">跌停</span>
              <span className="num text-down">{breadth.limitDown}</span>
            </div>
            <div>
              <span className="label">炸板</span>
              <span className="num">{breadth.broken}</span>
            </div>
            <div>
              <span className="label">封板率</span>
              <span className="num">{sealRate.toFixed(1)}%</span>
            </div>
          </div>

          <div className="thermo">
            <div className="thermo-head">
              <span className="label">
                情绪温度 · 6 分项{breadth.sentiment.historyMode === 'synthetic' ? ' · 模拟基准' : ''}
              </span>
              <span className="num">{breadth.temperature}</span>
            </div>
            <div className="thermo-track">
              <span className="thermo-marker" style={{ left: `${breadth.temperature}%` }} />
            </div>
            <div className="thermo-labels">
              <span>冰点</span>
              <span>中性</span>
              <span>过热</span>
            </div>
          </div>
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="03"
          title="上证指数 · 分时结构"
          sub="INTRADAY"
          className="span-8"
          bodyClass="tight"
          aside={
            <div className="legend">
              <span className={cx('legend-item', latestTone === 'down' ? 'text-down' : latestTone === 'up' ? 'text-up' : 'dim')}>
                <span className="swatch" />
                价格
              </span>
              <span className="legend-item text-brass">
                <span className="swatch" style={{ background: 'transparent', borderTop: '1px dashed var(--brass)' }} />
                均价
              </span>
              <span className="legend-item dim">成交额 {compactMoney(breadth.turnover)}</span>
            </div>
          }
          foot={
            <>
              <span>{hasIntraday ? `振幅 ${amplitude.toFixed(2)}% · 均价 ${fmt(latestAvg)}` : '分时数据待接入'}</span>
              <span>
                {hasIntraday
                  ? `${intradayStale ? `${dateLabel(data.intraday.date!)} 分时（上一交易日） · ` : ''}09:30 — 15:00 · ${intradayPoints.length} 点 · 1 分钟采样`
                  : '腾讯分时 · 盘中自动刷新'}
              </span>
            </>
          }
        >
          <div className="chart-meta">
            <div>
              <span className="label">最新</span>
              <span className={cx('num', `text-${latestTone}`)}>{fmt(latestPrice)}</span>
            </div>
            <div>
              <span className="label">均价</span>
              <span className="num">{fmt(latestAvg)}</span>
            </div>
            <div>
              <span className="label">昨收</span>
              <span className="num">{fmt(data.intraday.prevClose)}</span>
            </div>
            <div>
              <span className="label">成交</span>
              <span className="num">{fmt(breadth.turnover / 10000, 2)} 万亿</span>
            </div>
          </div>
          <IntradayChart points={intradayPoints} prevClose={data.intraday.prevClose} />
        </Panel>

        <Panel
          idx="04"
          title="涨跌分布"
          sub="DISTRIBUTION"
          className="span-4"
          bodyClass="tight"
          aside={<span className="panel-note">沪深A股 {totalStocks.toLocaleString('zh-CN')} 只 · 不含北交所</span>}
        >
          <DistributionChart data={data.distribution} />
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="05"
          title="情绪结构"
          sub="SENTIMENT · 6 FACTORS"
          className="span-12"
          bodyClass="tight"
          aside={
            <div className="legend">
              <span className="legend-item text-brass">
                温度 {breadth.temperature} · {breadth.emotion}
              </span>
              <span className="legend-item dim">
                分位模型 {breadth.sentiment.version}
                {breadth.sentiment.historyMode === 'synthetic' ? ' · 模拟基准' : ' · 真实历史'}
              </span>
            </div>
          }
          foot={
            <>
              <span>
                温度 = Σ（分位 × 权重）= {breadth.sentiment.score.toFixed(1)} → {breadth.temperature}
              </span>
              <span>
                分位窗口 {breadth.sentiment.window} 个交易日 · 不含今日
                {breadth.sentiment.historyMode === 'synthetic'
                  ? ' · 模拟基准（非真实历史）'
                  : ' · 真实历史基准'}
                {poolStale ? ` · 涨停/溢价口径截至 ${dateLabel(breadth.poolDate!)}` : ''}
              </span>
            </>
          }
        >
          <SentimentBreakdown reading={breadth.sentiment} />
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="06"
          title="行业热力"
          sub="SECTOR HEATMAP"
          className="span-8"
          bodyClass="flush"
          aside={
            <>
              <div className="seg" role="group" aria-label="行业热力排序">
                <button
                  type="button"
                  className={heatSort === 'turnover' ? 'active' : ''}
                  onClick={() => setHeatSort('turnover')}
                >
                  成交额
                </button>
                <button
                  type="button"
                  className={heatSort === 'changePct' ? 'active' : ''}
                  onClick={() => setHeatSort('changePct')}
                >
                  涨幅
                </button>
              </div>
              <div className="legend">
                <span className="legend-item text-down">
                  <span className="swatch dot" style={{ width: 7, height: 7 }} />
                  -3% 以下
                </span>
                <span className="legend-item text-up">
                  <span className="swatch dot" style={{ width: 7, height: 7 }} />
                  +3% 以上
                </span>
              </div>
            </>
          }
          foot={
            <>
              <span>
                {heatSort === 'turnover'
                  ? '面积 = 成交额 · 颜色 = 当日涨跌幅'
                  : `涨幅前 ${Math.min(HEAT_RANK_LIMIT, sectors.length)} · 共 ${sectors.length} 个行业 · 颜色 = 涨跌幅`}
              </span>
              <span>
                {sectorBasisText}
                {sectorSnapshotStale ? ` · 快照 ${dateLabel(data.sectorAsOf!)}` : ''} · {sectors.length} 个
              </span>
            </>
          }
        >
          <SectorHeatmap sectors={sectors} sortBy={heatSort} />
        </Panel>

        <Panel idx="07" title="资金与梯队" sub="CAPITAL / LADDER" className="span-4" bodyClass="tight">
          <div className="mini-head">
            <span className="label">主力净流入</span>
            <span className="panel-note">亿元</span>
          </div>
          <div className="flow-mini">
            {[...inflowTop, ...outflow].map((sector, index) => (
              <div className={cx('flow-mini-row', index === 3 && 'divider')} key={sector.name}>
                <span className="flow-mini-name" title={sector.name}>
                  {sector.name}
                </span>
                <span className="flow-mini-bar">
                  <Meter
                    value={Math.abs(sector.netInflow)}
                    max={maxFlow}
                    tone={sector.netInflow >= 0 ? 'up' : 'down'}
                    height={3}
                  />
                </span>
                <span className={cx('num', sector.netInflow >= 0 ? 'text-up' : 'text-down')}>
                  {signed(sector.netInflow, 1)}
                </span>
              </div>
            ))}
          </div>

          <div className="mini-head ladder-head">
            <span className="label">连板梯队</span>
            <span className="panel-note">
              涨停 {breadth.limitUp} 家{poolStale ? ` · 截至 ${dateLabel(breadth.poolDate!)}` : ''}
            </span>
          </div>
          <div className="ladder">
            {data.ladders.map((group, index) => {
              const expanded = expandedLevels.includes(group.level);
              const hiddenCount = group.stocks.length - LADDER_STOCKS_VISIBLE;
              const visibleStocks = expanded ? group.stocks : group.stocks.slice(0, LADDER_STOCKS_VISIBLE);
              return (
                <div className="ladder-row" key={group.level}>
                  <span className={cx('ladder-level', index === 0 && group.level !== '首板' && 'top')}>
                    {group.level}
                  </span>
                  <div className="ladder-stocks">
                    <div className={cx('ladder-chips', expanded && 'scroll')}>
                      {visibleStocks.map((stock) => (
                        <span className="chip chip--ghost" key={stock}>
                          {stock}
                        </span>
                      ))}
                    </div>
                    {hiddenCount > 0 && (
                      <button
                        type="button"
                        className="ladder-more"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedLevels((prev) =>
                            prev.includes(group.level)
                              ? prev.filter((level) => level !== group.level)
                              : [...prev, group.level],
                          )
                        }
                      >
                        {expanded ? '收起' : `展开另外 ${hiddenCount} 只`}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      </div>

      <div className="grid">
        <Panel idx="08" title="结构速读" sub="STRUCTURE NOTES" className="span-12" bodyClass="flush">
          <div className="insight-grid">
            {data.insights.map((insight, index) => (
              <Link className="insight" to={insight.href} key={insight.id}>
                <span className="insight-idx">0{index + 1}</span>
                <p>{insight.text}</p>
                <ArrowUpRight size={13} className="insight-arrow" />
              </Link>
            ))}
          </div>
        </Panel>
      </div>

      <PageFoot source={data.source.provider} />
    </div>
  );
}
