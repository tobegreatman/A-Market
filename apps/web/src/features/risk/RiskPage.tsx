import {
  RISK_AXIS_STATE_LABEL,
  RISK_STATE_LABEL,
  RISK_VALIDATION_BOARD,
  RISK_VALIDATION_LABEL,
  riskStateFromScore,
  type RiskAxis,
  type RiskEpisode,
  type RiskHistoryPoint,
  type RiskObservation,
  type RiskPayload,
  type RiskState,
  type RiskSubSignal,
  type RiskValidation,
} from '@am/contracts';
import { api } from '../../lib/api';
import { useAsync } from '../../lib/hooks';
import { cx, dateLabel, fmt, signed } from '../../lib/format';
import { Panel } from '../../components/Panel';
import { PageHeader } from '../../components/PageHeader';
import { PageFoot } from '../../components/PageFoot';
import { Meter } from '../../components/Meter';
import { RefreshIcon } from '../../components/Icons';

/* ------------------------------- 视觉映射 ------------------------------- */

function stateClass(state: RiskState): string {
  if (state === 'capitulation') return 'extreme';
  if (state === 'calm') return 'calm';
  if (state === 'stress') return 'stress';
  if (state === 'normal') return 'normal';
  return 'unknown';
}

function stateColor(state: RiskState): string {
  if (state === 'calm') return 'var(--down)';
  if (state === 'normal') return 'var(--brass)';
  if (state === 'stress') return 'var(--up)';
  if (state === 'capitulation') return 'var(--up-strong)';
  return 'var(--text-4)';
}

function reading(signal: RiskSubSignal): string {
  if (signal.value === null) return '—';
  const value = signal.value;
  switch (signal.unit) {
    case '%':
      return `${value.toFixed(2)}%`;
    case 'bp':
      return `${value.toFixed(2)}bp`;
    case '亿元':
      return `${fmt(value, 1)} 亿`;
    case '万亿元':
      return `${value.toFixed(4)} 万亿`;
    case '倍':
      return `${value.toFixed(2)}×`;
    case 'pp':
      return `${signed(value, 2)}pp`;
    case '板':
      return `${value} 板`;
    default:
      return `${value}${signal.unit ? ` ${signal.unit}` : ''}`;
  }
}

function StateChip({ state, label }: { state: RiskState; label: string }) {
  return (
    <span className={cx('risk-state-chip', stateClass(state))}>
      <span className="dot" />
      {label}
    </span>
  );
}

/** 0–100 压力强度 → 位置档，阈值与 riskStateFromScore 保持一致 */
function bandOf(score: number | null): { state: RiskState; label: string } | null {
  if (score === null || !Number.isFinite(score)) return null;
  const state = riskStateFromScore(score);
  if (state === 'unknown') return null;
  return { state, label: RISK_AXIS_STATE_LABEL[state] };
}

const SCALE_STOPS: Array<{ state: RiskState; label: string; range: string; width: number }> = [
  { state: 'calm', label: '低位', range: '0–39', width: 40 },
  { state: 'normal', label: '常态', range: '40–74', width: 35 },
  { state: 'stress', label: '高位', range: '75–89', width: 15 },
  { state: 'capitulation', label: '极值', range: '90–100', width: 10 },
];

/** 带刻度的强度尺：让分数直接落在「低位 / 常态 / 高位 / 极值」区间里 */
function ScoreScale({ score }: { score: number | null }) {
  if (score === null) return null;
  const clamped = Math.max(0, Math.min(100, score));
  return (
    <div className="risk-scale" aria-hidden="true">
      <span className="risk-scale-track">
        {SCALE_STOPS.map((stop) => (
          <span
            key={stop.state}
            className={cx('risk-scale-zone', stateClass(stop.state))}
            style={{ width: `${stop.width}%` }}
          />
        ))}
        <span className="risk-scale-marker" style={{ left: `${clamped}%` }} />
      </span>
      <span className="risk-scale-labels">
        {SCALE_STOPS.map((stop) => (
          <i key={stop.state} style={{ width: `${stop.width}%` }}>
            {stop.label}
          </i>
        ))}
      </span>
    </div>
  );
}

function ValidationBadge({ value }: { value: RiskValidation }) {
  const cls =
    value === 'validated_state' ? 'validated' : value === 'observation' ? 'observation' : 'untested';
  return <span className={cx('risk-validation', cls)}>{RISK_VALIDATION_LABEL[value]}</span>;
}

/* -------------------------------- 雷达图 -------------------------------- */

const RADAR_SIZE = 400;
const RADAR_CENTER = RADAR_SIZE / 2;
const RADAR_RADIUS = 136;
const RADAR_ANGLES = [-90, -30, 30, 90, 150, 210];

function radarPoint(index: number, score: number, radius: number) {
  const angle = (RADAR_ANGLES[index] * Math.PI) / 180;
  const r = (radius * Math.max(0, Math.min(100, score))) / 100;
  return {
    x: RADAR_CENTER + Math.cos(angle) * r,
    y: RADAR_CENTER + Math.sin(angle) * r,
  };
}

function radarPolygon(scores: number[], radius: number) {
  return scores
    .map((score, index) => {
      const point = radarPoint(index, score, radius);
      return `${point.x.toFixed(1)},${point.y.toFixed(1)}`;
    })
    .join(' ');
}

function RiskRadar({ axes }: { axes: RiskAxis[] }) {
  const scores = axes.map((axis) => axis.score ?? 0);
  const rings = [25, 50, 75, 100];
  return (
    <div className="risk-radar">
      <svg viewBox={`0 0 ${RADAR_SIZE} ${RADAR_SIZE}`} role="img" aria-label="六轴压力雷达">
        {rings.map((ring) => (
          <polygon
            key={ring}
            points={radarPolygon(new Array(6).fill(ring), RADAR_RADIUS)}
            className={ring === 100 ? 'risk-radar-ring outer' : 'risk-radar-ring'}
          />
        ))}
        {RADAR_ANGLES.map((angle, index) => {
          const end = radarPoint(index, 100, RADAR_RADIUS);
          return (
            <line
              key={angle}
              x1={RADAR_CENTER}
              y1={RADAR_CENTER}
              x2={end.x}
              y2={end.y}
              className="risk-radar-spoke"
            />
          );
        })}

        <polygon points={radarPolygon(scores, RADAR_RADIUS)} className="risk-radar-area" />
        <polygon points={radarPolygon(scores, RADAR_RADIUS)} className="risk-radar-line" fill="none" />

        {axes.map((axis, index) => {
          const point = radarPoint(index, axis.score ?? 0, RADAR_RADIUS);
          const labelPoint = radarPoint(index, 100, RADAR_RADIUS + 30);
          const anchor = Math.abs(labelPoint.x - RADAR_CENTER) < 8 ? 'middle' : labelPoint.x > RADAR_CENTER ? 'start' : 'end';
          return (
            <g key={axis.key}>
              <circle
                cx={point.x}
                cy={point.y}
                r={4}
                fill={stateColor(axis.state)}
                stroke="var(--surface-panel-a)"
                strokeWidth={1.5}
              >
                <title>
                  {axis.name} · {axis.score ?? '—'} · {RISK_AXIS_STATE_LABEL[axis.state]}
                </title>
              </circle>
              <text x={labelPoint.x} y={labelPoint.y - 3} textAnchor={anchor} className="risk-radar-name">
                {axis.name}
              </text>
              <text
                x={labelPoint.x}
                y={labelPoint.y + 11}
                textAnchor={anchor}
                className="risk-radar-score"
                fill={stateColor(axis.state)}
              >
                {axis.score ?? '—'}
              </text>
            </g>
          );
        })}

        <rect
          x={RADAR_CENTER - 50}
          y={RADAR_CENTER - 22}
          width={100}
          height={40}
          rx={2}
          className="risk-radar-center-bg"
        />
        <text x={RADAR_CENTER} y={RADAR_CENTER - 5} textAnchor="middle" className="risk-radar-center">
          NO COMPOSITE
        </text>
        <text x={RADAR_CENTER} y={RADAR_CENTER + 11} textAnchor="middle" className="risk-radar-center-sub">
          不合成总分
        </text>
      </svg>
      <p className="risk-radar-caption">
        0–100 为压力强度（越高越紧张）：分位轴取历史分位，未回测轴取日内合成分。六轴不加权求和。
      </p>
    </div>
  );
}

/* ------------------------------- 轴读数卡片 ------------------------------- */

function SignalRow({ signal }: { signal: RiskSubSignal }) {
  const band = bandOf(signal.percentile);
  return (
    <div className="risk-signal" title={signal.note ?? signal.source}>
      <span className="risk-signal-label">{signal.label}</span>
      <span className="risk-signal-value num">{reading(signal)}</span>
      <span className="risk-signal-pct">
        {signal.percentile === null ? '—' : `分位 ${signal.percentile}`}
        {band && <em className={cx('risk-band', stateClass(band.state))}>{band.label}</em>}
      </span>
    </div>
  );
}

function AxisCard({ axis }: { axis: RiskAxis }) {
  return (
    <article className="risk-axis">
      <header className="risk-axis-head">
        <div className="risk-axis-title">
          <span className="risk-axis-name">{axis.name}</span>
          <StateChip state={axis.state} label={RISK_AXIS_STATE_LABEL[axis.state]} />
        </div>
        <ValidationBadge value={axis.validation} />
      </header>

      <div className="risk-axis-score-row">
        <span className={cx('risk-axis-score display', `risk-text-${stateClass(axis.state)}`)}>
          {axis.score ?? '—'}
        </span>
        <div className="risk-axis-score-meta">
          <span>{axis.scoreBasis}</span>
          <ScoreScale score={axis.score} />
        </div>
      </div>

      <p className="risk-axis-headline">{axis.headline}</p>
      <p className="risk-axis-detail">{axis.detail}</p>

      <div className="risk-signals">
        {axis.subSignals.map((signal) => (
          <SignalRow key={signal.key} signal={signal} />
        ))}
      </div>

      <footer className="risk-axis-foot">
        <span>{axis.source}</span>
        <span>{axis.asOf ? dateLabel(axis.asOf) : '时间未知'}</span>
      </footer>
    </article>
  );
}

/* ------------------------------- 观察项卡片 ------------------------------- */

function ObservationCard({ item }: { item: RiskObservation }) {
  return (
    <article className="risk-observe">
      <header className="risk-observe-head">
        <span className="risk-observe-name">{item.name}</span>
        <ValidationBadge value={item.validation} />
      </header>
      <div className="risk-observe-score">
        <span className={cx('display', `risk-text-${stateClass(item.state)}`)}>{item.score ?? '—'}</span>
        <span className="risk-observe-basis">{item.scoreBasis}</span>
        <StateChip state={item.state} label={RISK_AXIS_STATE_LABEL[item.state]} />
      </div>
      <p className="risk-observe-headline">{item.headline}</p>
      <p className="risk-observe-detail">{item.detail}</p>
      <div className="risk-signals">
        {item.subSignals.map((signal) => (
          <SignalRow key={signal.key} signal={signal} />
        ))}
      </div>
      <footer className="risk-axis-foot">
        <span>{item.source}</span>
        <span>{item.asOf ? dateLabel(item.asOf) : '时间未知'}</span>
      </footer>
    </article>
  );
}

/* ------------------------------- 市场状态阶梯 ------------------------------- */

const STATE_LADDER: Array<{ state: RiskState; label: string; rule: string; detail: string }> = [
  {
    state: 'calm',
    label: '平静',
    rule: '高位轴 ≤ 1，且波动 < 85',
    detail: '没有多轴共振，整体压力偏低',
  },
  {
    state: 'normal',
    label: '常态',
    rule: '高位轴 = 2',
    detail: '局部有压力，但未形成共振',
  },
  {
    state: 'stress',
    label: '压力',
    rule: '高位轴 ≥ 3，或波动 ≥ 85，或波动 ≥ 80 且广度 ≥ 75',
    detail: '多维压力同时抬升',
  },
  {
    state: 'capitulation',
    label: '出清',
    rule: '波动 ≥ 90 且跌停占比 ≥ 1%',
    detail: '极端同步抛售',
  },
];

function stateReason(data: RiskPayload): string {
  const vol = data.axes.find((axis) => axis.key === 'volatility')?.score ?? null;
  const breadth = data.axes.find((axis) => axis.key === 'breadth')?.score ?? null;
  const count = data.highAxes.length;
  switch (data.state) {
    case 'capitulation':
      return `波动 ${vol ?? '—'} ≥ 90，且跌停占比 ≥ 1%`;
    case 'stress':
      if (count >= 3) return `高位轴 ${count}/6（${data.highAxes.map((axis) => axis.name).join('、')}）≥ 3`;
      if (vol !== null && vol >= 85) return `波动 ${vol} ≥ 85`;
      return `波动 ${vol ?? '—'} ≥ 80，且广度 ${breadth ?? '—'} ≥ 75`;
    case 'calm':
      return `高位轴 ${count}/6 ≤ 1`;
    case 'normal':
      return `高位轴 ${count}/6 = 2`;
    default:
      return '波动轴不可用，无法判定';
  }
}

function StateLadder({ current, highAxes }: { current: RiskState; highAxes: RiskPayload['highAxes'] }) {
  return (
    <div className="risk-ladder">
      <div className="risk-ladder-grid">
        {STATE_LADDER.map((item, index) => (
          <div
            key={item.state}
            className={cx('risk-ladder-card', stateClass(item.state), current === item.state && 'active')}
          >
            <div className="risk-ladder-top">
              <span className="risk-ladder-index">{String(index + 1).padStart(2, '0')}</span>
              <span className="risk-ladder-name">{item.label}</span>
              {current === item.state && <span className="risk-ladder-current">当前</span>}
            </div>
            <span className="risk-ladder-rule">{item.rule}</span>
            <span className="risk-ladder-detail">{item.detail}</span>
          </div>
        ))}
      </div>
      <p className="risk-ladder-note">
        当前高位轴 {highAxes.length} 个
        {highAxes.length > 0 ? `（${highAxes.map((axis) => axis.name).join('、')}）` : ''}。 轴的「低位 /
        常态 / 高位 / 极值」描述单轴位置；市场状态由上面的组合规则判定，不做加权总分。
      </p>
    </div>
  );
}

/* ------------------------------- 段式预警 ------------------------------- */

const EPISODE_LABEL: Record<RiskEpisode['level'], string> = {
  active: '压力段持续',
  watch: '新触发待确认',
  release: '解除观察中',
  none: '未触发',
};

function EpisodePanel({ episode }: { episode: RiskEpisode }) {
  return (
    <div className={cx('risk-episode', episode.level)}>
      <div className="risk-episode-head">
        <span className="risk-episode-level">{EPISODE_LABEL[episode.level]}</span>
        <span className="risk-episode-days">
          {episode.confirmedDays > 0 ? `连续 ${episode.confirmedDays} 个交易日` : '未形成连续段'}
        </span>
      </div>
      <h3 className="risk-episode-title">{episode.title}</h3>
      <p className="risk-episode-detail">{episode.detail}</p>

      <div className="risk-episode-rules">
        <div>
          <span className="risk-rule-head">今日触发读数</span>
          <ul>
            {episode.triggers.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div>
          <span className="risk-rule-head">解除条件</span>
          <ul>
            {episode.release.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>

      <p className="panel-note risk-episode-note">
        段式规则只用于组织描述，不构成预测。首次访问时历史为空，需下一交易日才能确认成段。
      </p>
    </div>
  );
}

/* ------------------------------- 历史轨迹 ------------------------------- */

function HistoryStrip({ history }: { history: RiskHistoryPoint[] }) {
  if (history.length < 2) {
    return (
      <div className="risk-history-empty">
        <span className="label">状态落盘</span>
        <p>自本页首次访问起按交易日落盘；至少 2 个交易日后显示轨迹。</p>
      </div>
    );
  }
  return (
    <div className="risk-history">
      <div className="risk-history-head">
        <span className="label">近 {history.length} 个交易日状态</span>
        <span className="panel-note">每日落盘 · 最高轴强度</span>
      </div>
      <div className="risk-history-bars">
        {history.map((point) => {
          const values = Object.values(point.scores).filter((value): value is number => typeof value === 'number');
          const max = values.length > 0 ? Math.max(...values) : 0;
          return (
            <span
              key={point.date}
              className={cx('risk-history-bar', stateClass(point.state))}
              style={{ height: `${Math.max(8, Math.min(100, max))}%` }}
              title={`${point.date} · ${RISK_STATE_LABEL[point.state]} · 最高轴 ${Math.round(max)}`}
            />
          );
        })}
      </div>
    </div>
  );
}

/* -------------------------------- 页面 -------------------------------- */

function LoadingPage() {
  return (
    <div className="page">
      <PageHeader
        serial="05"
        kicker="RISK RADAR / 风险"
        title="市场压力监测"
        deck="六轴当前状态、验证徽标与段式预警。只描述压力，不合成总分，不承诺预测。"
      />
      <div className="grid">
        <Panel idx="01" title="六轴压力雷达" className="span-7 panel--lead" bodyClass="center">
          <div className="skeleton" style={{ width: '100%', height: 400 }} />
        </Panel>
        <Panel idx="02" title="段式预警" className="span-5" bodyClass="center">
          <div className="skeleton" style={{ width: '100%', height: 400 }} />
        </Panel>
      </div>
    </div>
  );
}

function ErrorPage({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="page">
      <PageHeader
        serial="05"
        kicker="RISK RADAR / 风险"
        title="市场压力监测"
        deck="六轴当前状态、验证徽标与段式预警。只描述压力，不合成总分，不承诺预测。"
      />
      <div className="grid">
        <Panel idx="01" title="风险数据暂不可用" className="span-12" bodyClass="center">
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

function StatBand({ data }: { data: RiskPayload }) {
  const pcr = data.observations.find((item) => item.key === 'pcr');
  const credit = data.observations.find((item) => item.key === 'credit');
  return (
    <div className="stat-band">
      <div className="stat-band-item">
        <span className="label">市场状态</span>
        <span className={cx('stat-band-value display', `risk-text-${stateClass(data.state)}`)}>{data.stateLabel}</span>
        <span className="stat-band-note">六轴规则判定 · 非综合分</span>
      </div>
      <div className="stat-band-item">
        <span className="label">高位轴</span>
        <span className="stat-band-value num">
          {data.highAxes.length}
          <span className="risk-stat-unit"> / 6</span>
        </span>
        <span className="stat-band-note">
          {data.highAxes.length > 0 ? data.highAxes.map((axis) => axis.name).join(' · ') : '无轴进入 ≥75'}
        </span>
      </div>
      <div className="stat-band-item">
        <span className="label">数据覆盖</span>
        <span className="stat-band-value num">
          {data.coverage.available}
          <span className="risk-stat-unit"> / {data.coverage.total}</span>
        </span>
        <span className="stat-band-note">
          {data.coverage.missing.length > 0 ? `缺失：${data.coverage.missing.join('、')}` : '六轴全部可用'}
        </span>
      </div>
      <div className="stat-band-item">
        <span className="label">段式预警</span>
        <span className={cx('stat-band-value display', `risk-text-${stateClass(data.state)}`)}>
          {data.episode.level === 'active' ? '持续' : data.episode.level === 'watch' ? '待确认' : data.episode.level === 'release' ? '解除中' : '未触发'}
        </span>
        <span className="stat-band-note">{data.episode.confirmedDays > 0 ? `连续 ${data.episode.confirmedDays} 日` : '六轴未形成组合'}</span>
      </div>
      <div className="stat-band-item">
        <span className="label">期权 PCR 分位</span>
        <span className="stat-band-value num">{pcr?.score ?? '—'}</span>
        <span className="stat-band-note">
          {credit?.score != null ? `信用利差分位 ${credit.score} · 均不进入雷达` : '信用利差暂不可用 · 不进入雷达'}
        </span>
      </div>
    </div>
  );
}

/* ------------------------------- 风险总览 ------------------------------- */

/* 风险等级：由六轴状态档位直接映射，不是加权评分 */
const RISK_LEVEL: Record<RiskState, { label: string; tone: string }> = {
  calm: { label: '低', tone: 'low' },
  normal: { label: '中等', tone: 'mid' },
  stress: { label: '高', tone: 'high' },
  capitulation: { label: '极高', tone: 'extreme' },
  unknown: { label: '待定', tone: 'unknown' },
};

function RiskLevelTag({ state }: { state: RiskState }) {
  const level = RISK_LEVEL[state];
  return (
    <span
      className={cx('risk-level', level.tone)}
      title="风险等级由六轴状态档位映射，不是综合评分，也不代表涨跌方向"
    >
      <span className="risk-level-cap">风险等级</span>
      <b>{level.label}</b>
    </span>
  );
}

function RiskOverview({ data }: { data: RiskPayload }) {
  return (
    <section className={cx('risk-overview', stateClass(data.state))} aria-label="风险总览">
      <header className="risk-overview-head">
        <span className="risk-overview-kicker">RISK OVERVIEW / 风险总览</span>
        <span className="risk-overview-tags">
          <RiskLevelTag state={data.state} />
          <StateChip state={data.state} label={data.stateLabel} />
        </span>
      </header>
      <p className="risk-overview-line">{data.overview}</p>
      {data.focus.length > 0 && (
        <div className="risk-overview-focus">
          <span className="risk-overview-focus-cap">关注点</span>
          <ul>
            {data.focus.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      <footer className="risk-overview-foot">
        <span>依据：六轴当前读数 + 段式规则</span>
        <span>一句话状态描述 · 不合成总分 · 不构成预测</span>
      </footer>
    </section>
  );
}

export function RiskPage() {
  const { data, error, reload } = useAsync(() => api.risk(), []);

  if (error) return <ErrorPage message={error.message} retry={reload} />;
  if (!data) return <LoadingPage />;

  const isLive = data.source.mode !== 'demo';

  return (
    <div className="page">
      <PageHeader
        serial="05"
        kicker="RISK RADAR / 风险"
        title="市场压力监测"
        deck="六轴当前状态、原始读数、历史分位与验证徽标。这里不输出综合风险分，也不承诺预测；未通过回测的信号只作为观察项。"
        asOf={data.generatedAt}
        source={data.source}
        note="段式规则需下一交易日确认 · 不构成预测"
      />

      {!isLive && (
        <div className="data-alert" role="alert">
          <span className="data-alert-tag">演示数据</span>
          <span>{data.source.note ?? '实时风险数据不可用，当前展示本地演示快照，请勿据此判断市场状态。'}</span>
        </div>
      )}

      <RiskOverview data={data} />

      <StatBand data={data} />

      <div className="grid">
        <Panel
          idx="01"
          title="六轴压力雷达"
          sub="SIX-AXIS RADAR"
          className="span-7 panel--lead"
          bodyClass="tight"
          aside={
            <button type="button" className="btn icon" onClick={reload} title="刷新风险读数" aria-label="刷新风险读数">
              <RefreshIcon size={13} />
            </button>
          }
          foot={
            <>
              <span>雷达面积 = 六轴压力强度，非概率 · 不做加权求和</span>
              <span>{data.highAxes.length > 0 ? `高位：${data.highAxes.map((axis) => axis.name).join('、')}` : '无轴 ≥75'}</span>
            </>
          }
        >
          <div className="risk-radar-layout">
            <RiskRadar axes={data.axes} />
            <aside className="risk-radar-side">
              <div className="risk-state-hero">
                <span className="label">当前状态</span>
                <span className={cx('risk-state-hero-value display', `risk-text-${stateClass(data.state)}`)}>
                  {data.stateLabel}
                </span>
                <span className="risk-state-reason">判定：{stateReason(data)}</span>
              </div>
              <p className="risk-summary">{data.summary}</p>
              <div className="risk-coverage">
                <span className="label">覆盖度</span>
                <Meter value={(data.coverage.available / data.coverage.total) * 100} tone="brass" height={3} />
                <span className="panel-note">
                  {data.coverage.available}/{data.coverage.total} 轴可用
                  {data.coverage.missing.length > 0 ? ` · 缺失 ${data.coverage.missing.join('、')}` : ''}
                </span>
              </div>
              <HistoryStrip history={data.history} />
            </aside>
          </div>
        </Panel>

        <Panel
          idx="02"
          title="段式预警"
          sub="EPISODE"
          className="span-5"
          bodyClass="tight"
          aside={<span className="panel-note">确认 / 解除条件</span>}
        >
          <EpisodePanel episode={data.episode} />
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="03"
          title="市场状态阶梯"
          sub="STATE LADDER"
          className="span-12"
          aside={<span className="panel-note">规则判定 · 非加权总分</span>}
          foot={
            <>
              <span>平静 / 常态 / 压力 / 出清是描述档位，不是概率</span>
              <span>波动轴不可用时显示「待补」，不强行判定</span>
            </>
          }
        >
          <StateLadder current={data.state} highAxes={data.highAxes} />
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="04"
          title="六轴读数"
          sub="READINGS"
          className="span-12"
          aside={<span className="panel-note">原始值 · 分位 · 时间 · 来源 · 验证等级</span>}
          foot={
            <>
              <span>分位轴：历史分位越高，当前状态越极端；合成分：当日压力的归一化描述</span>
              <span>徽标「已验证状态轴 / 仅观察 / 未回测」直接对应回测结论</span>
            </>
          }
        >
          <div className="risk-score-legend">
            <span className="risk-score-legend-cap">压力强度尺 · 0–100</span>
            {SCALE_STOPS.map((stop) => (
              <span key={stop.state} className="risk-score-legend-item">
                <b className={cx(`risk-text-${stateClass(stop.state)}`)}>{stop.label}</b>
                <em>{stop.range}</em>
              </span>
            ))}
            <span className="risk-score-legend-note">
              分数越高 = 当前状态越极端（压力越大）· 不代表涨跌方向或好坏判断
            </span>
          </div>
          <div className="risk-axis-grid">
            {data.axes.map((axis) => (
              <AxisCard key={axis.key} axis={axis} />
            ))}
          </div>
        </Panel>
      </div>

      <div className="grid">
        <Panel
          idx="05"
          title="观察项"
          sub="OBSERVATION ONLY"
          className="span-5"
          aside={<span className="panel-note">不进入雷达评分</span>}
        >
          <div className="risk-observe-list">
            {data.observations.map((item) => (
              <ObservationCard key={item.key} item={item} />
            ))}
          </div>
        </Panel>

        <Panel
          idx="06"
          title="验证记分牌"
          sub="VALIDATION BOARD"
          className="span-7"
          bodyClass="flush"
          aside={<span className="panel-note">M0 / M0.5 预注册回测</span>}
          foot={
            <>
              <span>AUC / lift / ΔAUC 均为未来 20 日最大回撤口径</span>
              <span>样本区间与分年稳定性见备注</span>
            </>
          }
        >
          <div className="tbl-wrap" style={{ maxHeight: 530 }}>
            <table className="tbl risk-board">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>样本</th>
                  <th>指标</th>
                  <th>结论</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody>
                {RISK_VALIDATION_BOARD.map((row) => (
                  <tr key={row.model}>
                    <td>{row.model}</td>
                    <td className="risk-board-sample">{row.sample}</td>
                    <td>{row.metric}</td>
                    <td>
                      <span
                        className={cx(
                          'risk-verdict',
                          row.verdict === '通过'
                            ? 'pass'
                            : row.verdict === '仅状态'
                              ? 'state'
                              : row.verdict === '观察'
                                ? 'observe'
                                : 'fail',
                        )}
                      >
                        {row.verdict}
                      </span>
                    </td>
                    <td className="risk-board-note">{row.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>

      <div className="grid">
        <Panel idx="07" title="口径与限制" sub="CAVEATS" className="span-12">
          <ul className="risk-caveats">
            {data.caveats.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </Panel>
      </div>

      <PageFoot source={data.source.provider} />
    </div>
  );
}
