import type {
  ThemeModel,
  ThemeScorePart,
  ThemeStage,
  ThemeStageQuality,
  ThemeTrendBasis,
} from './types';

/**
 * 主线强度 / 拥挤度 / 阶段 v1.2
 *
 * 强度回答「这条线现在有多强」，由四个分项加权：
 *   相对涨幅 30% · 资金强度 25% · 涨停扩散 20% · 趋势持续性 25%
 * 拥挤度回答「这条线有多挤」，由三个参与度分项加权：
 *   成交占比 40% · 换手率 30% · 热度水位 30%
 *
 * v1.1 修正阶段判定口径：spark 只是 0-100 的展示用强度指数，不能拿它算收益率。
 * 提供真实价格序列（prices）时，阶段使用真实 5 日 / 区间收益率；
 * 未提供时退回指数口径，仅用于演示数据。真实样本不足时关闭退潮结论并标注 limited。
 *
 * v1.2 校准资金强度锚点：全单净额口径下 |净流入率| 的 P95 约 18%，
 * ±15% 会让强势主题过早顶格；改为 ±20%，只让真正的极端读数满分。
 *
 * 所有分项先映射到 0-100 再按权重合成，映射锚点写在下方常量里，
 * 换一批数据仍然可复算，不依赖人工填分。
 */

export const THEME_MODEL_VERSION = 'v1.2';

/** 阶段判定所需的最小真实价格样本数；不足时不做 20 日趋势结论 */
export const STAGE_HISTORY_MIN = 10;

export const STRENGTH_WEIGHTS = {
  relChange: 0.3,
  flow: 0.25,
  limitUp: 0.2,
  trend: 0.25,
} as const;

export const CROWDING_WEIGHTS = {
  heat: 0.4,
  turnoverRate: 0.3,
  level: 0.3,
} as const;

/**
 * 分项锚点：value=0 → 50 分，value=±anchor → 0/100 分。
 * 相对涨幅 ±4 个百分点、5 日动量 ±15 点，都是一天内较极端的读数。
 *
 * 资金强度锚点按 2026-11-26 全单净额口径校准：
 * - 概念池（成交≥20 亿、成分≥10、剔除风格/指数）|净流入率|：P90 12.7%、P95 18.0%
 * - 当前主线样本 20 日 |净流入率|：P90 17.0%、P95 22.0%
 * 取 ±20% 为满分锚点（约 P95），避免 18% 左右的强势主题直接顶格；
 * 旧 ±15% 会覆盖约 P90，导致强势主题资金分项缺少区分度。
 */
export const SCORE_ANCHORS = {
  relChange: 4,
  flow: 20,
  momentum5: 15,
  heat: 5,
  turnoverRate: 6,
} as const;

/** 涨停家数达到该值即满分 */
export const LIMIT_UP_FULL_SCORE = 6;

export interface ThemeModelInput {
  changePct: number;
  inflow: number;
  turnover: number;
  floatCap: number;
  limitUp: number;
  /** 20 日主题强度指数，0-100（仅展示/强度分项，不能用于计算收益率） */
  spark: number[];
  /**
   * 真实板块平均价序列（时间正序，最多 20 日）。
   * 提供后阶段按真实收益率判定；不提供时退回指数口径（仅用于演示）。
   */
  prices?: number[];
  /** 全市场成交额，亿元 */
  marketTurnover: number;
  /** 基准指数涨幅（沪深300），% */
  marketChangePct: number;
}

export interface TrendStats {
  /** 5 日强度指数变化（点），用于强度分项 */
  momentum5: number;
  /** 近 10 日上行占比 0-1，用于强度分项 */
  persistence: number;
  /** 阶段用 5 日动量：real 口径为 %，index 口径为强度指数点数 */
  stageMomentum5: number;
  /** 阶段用区间收益：real 口径为 %，index 口径为强度指数百分比 */
  ret20: number;
  /** 真实价格样本数（0 表示未提供真实价格） */
  historyDays: number;
  basis: ThemeTrendBasis;
}

export interface StageContext {
  basis?: ThemeTrendBasis;
  historyDays?: number;
}

export interface ThemeModelResult {
  strength: number;
  crowding: number;
  stage: ThemeStage;
  model: ThemeModel;
}

function round(n: number, digits = 1): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** 0 对应 50 分，正负 anchor 对应 100 / 0 分 */
function anchored(value: number, anchor: number): number {
  if (!Number.isFinite(value) || anchor <= 0) return 50;
  return round(clamp(50 + (value / anchor) * 50, 0, 100), 1);
}

/** 0 起步、cap 对应满分的线性映射 */
function capped(value: number, cap: number): number {
  if (!Number.isFinite(value) || cap <= 0) return 0;
  return round(clamp((value / cap) * 100, 0, 100), 1);
}

function signedPoints(points: number): string {
  const rounded = Math.round(points);
  return `${rounded > 0 ? '+' : ''}${rounded}`;
}

function buildPart(
  part: Omit<ThemeScorePart, 'contribution' | 'score'> & { rawScore: number },
): ThemeScorePart {
  const score = round(part.rawScore, 1);
  return {
    key: part.key,
    label: part.label,
    value: round(part.value, part.digits),
    unit: part.unit,
    digits: part.digits,
    score,
    weight: part.weight,
    contribution: round(score * part.weight, 2),
    formula: part.formula,
    note: part.note,
  };
}

/**
 * 强度分项沿用 spark（展示用强度指数）；阶段则优先使用真实价格：
 * - 提供 prices：stageMomentum5 / ret20 为真实收益率（%）
 * - 未提供 prices：退回 spark 指数口径（仅演示数据）
 */
export function trendStats(spark: number[], prices?: number[]): TrendStats {
  const hasPriceInput = Array.isArray(prices);
  const clean = (prices ?? []).filter((price) => Number.isFinite(price) && price > 0).slice(-20);
  const basis: ThemeTrendBasis = hasPriceInput ? 'real' : 'index';

  const enoughSpark = spark.length >= 20;
  const lastSpark = spark.length > 0 ? spark[spark.length - 1] : 50;
  const momentum5 = enoughSpark ? lastSpark - spark[spark.length - 6] : 0;
  const window = spark.slice(-11);
  let up = 0;
  for (let i = 1; i < window.length; i++) if (window[i] > window[i - 1]) up += 1;
  const persistence = enoughSpark ? up / Math.max(1, window.length - 1) : 0.5;

  if (basis === 'real') {
    const last = clean.length > 0 ? clean[clean.length - 1] : 0;
    const stageMomentum5 = clean.length >= 6 ? (last / clean[clean.length - 6] - 1) * 100 : 0;
    const ret20 = clean.length >= 2 ? (last / clean[0] - 1) * 100 : 0;
    return { momentum5, persistence, stageMomentum5, ret20, historyDays: clean.length, basis };
  }

  return {
    momentum5,
    persistence,
    stageMomentum5: momentum5,
    ret20: spark.length >= 2 && spark[0] !== 0 ? (lastSpark / spark[0] - 1) * 100 : 0,
    historyDays: 0,
    basis,
  };
}

function signedPercent(value: number): string {
  return `${value > 0 ? '+' : ''}${round(value, 1)}%`;
}

/**
 * 阶段判定：先看区间趋势是否已经破坏，再看强度与 5 日动量，
 * 最后用拥挤度区分「发酵 / 分歧 / 萌芽」。
 *
 * real 口径下 momentum5 / ret20 均为真实收益率（%）；index 口径仅用于演示，
 * 单位是强度指数点数/百分比。真实价格样本不足 STAGE_HISTORY_MIN 时不做退潮结论。
 */
export function classifyStage(
  strength: number,
  crowding: number,
  momentum5: number,
  ret20: number,
  context: StageContext = {},
): { stage: ThemeStage; reason: string } {
  const basis = context.basis ?? 'index';
  const historyDays = context.historyDays ?? 0;
  const limited = basis === 'real' && historyDays < STAGE_HISTORY_MIN;
  const prefix = limited
    ? historyDays > 0
      ? `真实价格样本仅 ${historyDays} 日，阶段仅供参考；`
      : '无真实价格样本，阶段仅供参考；'
    : '';
  const windowLabel = basis === 'real' && historyDays < 20 ? `近 ${historyDays} 日` : '20 日';
  const momentumText = basis === 'real' ? signedPercent(momentum5) : `${signedPoints(momentum5)} 点`;
  const momentumLabel = basis === 'real' ? '5 日' : '5 日强度指数';

  if (!limited && ret20 < -10) {
    const retText = basis === 'real' ? signedPercent(ret20) : `${round(ret20, 1)}%`;
    return { stage: '退潮', reason: `${prefix}${windowLabel} ${retText}，趋势仍在出清` };
  }
  if (strength >= 65 && momentum5 >= 5) {
    return { stage: '加速', reason: `${prefix}强度 ${strength}，${momentumLabel} ${momentumText}` };
  }
  if (strength >= 50 && momentum5 < 3 && crowding >= 45) {
    return {
      stage: '分歧',
      reason: `${prefix}强度 ${strength} 但 ${momentumLabel}仅 ${momentumText}，动量走平而拥挤度仍有 ${crowding}`,
    };
  }
  if (strength < 50 && crowding < 40 && momentum5 > 0) {
    return {
      stage: '萌芽',
      reason: `${prefix}强度 ${strength}、拥挤 ${crowding} 均处低位，${momentumLabel} ${momentumText}`,
    };
  }
  if (strength >= 50) {
    return {
      stage: '发酵',
      reason: `${prefix}强度 ${strength}、拥挤 ${crowding}，${momentumLabel} ${momentumText}，尚未过热`,
    };
  }
  return {
    stage: '分歧',
    reason: `${prefix}强度 ${strength} 低于中位，动量 ${momentumText}，方向待确认`,
  };
}

export function buildThemeModel(input: ThemeModelInput): ThemeModelResult {
  const { momentum5, persistence, stageMomentum5, ret20, historyDays, basis } = trendStats(
    input.spark,
    input.prices,
  );
  const last = input.spark.length > 0 ? input.spark[input.spark.length - 1] : 50;

  const relChange = input.changePct - input.marketChangePct;
  const flowIntensity = input.turnover > 0 ? (input.inflow / input.turnover) * 100 : 0;
  const heat = input.marketTurnover > 0 ? (input.turnover / input.marketTurnover) * 100 : 0;
  const turnoverRate = input.floatCap > 0 ? (input.turnover / input.floatCap) * 100 : 0;

  const trendScore = round(anchored(momentum5, SCORE_ANCHORS.momentum5) * 0.6 + persistence * 100 * 0.4, 1);

  const strengthParts: ThemeScorePart[] = [
    buildPart({
      key: 'relChange',
      label: '相对涨幅',
      value: relChange,
      unit: '%',
      digits: 2,
      weight: STRENGTH_WEIGHTS.relChange,
      rawScore: anchored(relChange, SCORE_ANCHORS.relChange),
      formula: '主题均涨幅 − 沪深300 涨幅',
    }),
    buildPart({
      key: 'flow',
      label: '资金强度',
      value: flowIntensity,
      unit: '%',
      digits: 2,
      weight: STRENGTH_WEIGHTS.flow,
      rawScore: anchored(flowIntensity, SCORE_ANCHORS.flow),
      formula: '净流入 / 主题成交额（新浪全单口径）',
      note: `锚点 ±${SCORE_ANCHORS.flow}%`,
    }),
    buildPart({
      key: 'limitUp',
      label: '涨停扩散',
      value: input.limitUp,
      unit: '家',
      digits: 0,
      weight: STRENGTH_WEIGHTS.limitUp,
      rawScore: capped(input.limitUp, LIMIT_UP_FULL_SCORE),
      formula: `主题内涨停家数（${LIMIT_UP_FULL_SCORE} 家封顶）`,
    }),
    buildPart({
      key: 'trend',
      label: '趋势持续',
      value: momentum5,
      unit: '点',
      digits: 1,
      weight: STRENGTH_WEIGHTS.trend,
      rawScore: trendScore,
      formula: '5 日强度指数变化 60% + 近 10 日上行占比 40%',
      note: `5 日 ${signedPoints(momentum5)} 点 · 上行 ${Math.round(persistence * 10)}/10`,
    }),
  ];

  const crowdingParts: ThemeScorePart[] = [
    buildPart({
      key: 'heat',
      label: '成交占比',
      value: heat,
      unit: '%',
      digits: 2,
      weight: CROWDING_WEIGHTS.heat,
      rawScore: capped(heat, SCORE_ANCHORS.heat),
      formula: '主题成交额 / 全市场成交额',
    }),
    buildPart({
      key: 'turnoverRate',
      label: '换手率',
      value: turnoverRate,
      unit: '%',
      digits: 2,
      weight: CROWDING_WEIGHTS.turnoverRate,
      rawScore: capped(turnoverRate, SCORE_ANCHORS.turnoverRate),
      formula: '主题成交额 / 自由流通市值',
    }),
    buildPart({
      key: 'level',
      label: '热度水位',
      value: last,
      unit: '',
      digits: 0,
      weight: CROWDING_WEIGHTS.level,
      rawScore: clamp(last, 0, 100),
      formula: '20 日强度指数当前值',
    }),
  ];

  const strengthScore = round(
    strengthParts.reduce((a, p) => a + p.score * p.weight, 0),
    1,
  );
  const crowdingScore = round(
    crowdingParts.reduce((a, p) => a + p.score * p.weight, 0),
    1,
  );
  const strength = Math.round(strengthScore);
  const crowding = Math.round(crowdingScore);
  const { stage, reason } = classifyStage(strength, crowding, stageMomentum5, ret20, {
    basis,
    historyDays,
  });
  const stageQuality: ThemeStageQuality =
    basis === 'real' && historyDays < STAGE_HISTORY_MIN ? 'limited' : 'ok';

  return {
    strength,
    crowding,
    stage,
    model: {
      version: THEME_MODEL_VERSION,
      strengthScore,
      crowdingScore,
      strengthParts,
      crowdingParts,
      stage,
      stageReason: reason,
      trendBasis: basis,
      historyDays,
      stageQuality,
    },
  };
}
