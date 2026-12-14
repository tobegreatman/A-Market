import type { SessionState, SourceMeta } from './types';

/**
 * 描述型风险雷达。
 *
 * 设计原则（来自 M0 / M0.5 预注册回测结论）：
 * - 不输出综合风险分，不承诺预测未来回撤；
 * - 每个轴只展示当前读数、历史分位、状态与验证徽标；
 * - 未通过增量检验的 PCR / 信用利差只作为观察项，不进入雷达评分；
 * - 广度和拥挤度尚无历史落盘序列，标记为「未回测」，只做当日描述。
 */
export const RISK_MODEL_VERSION = 'risk-descriptive-v1';

export type RiskState = 'calm' | 'normal' | 'stress' | 'capitulation' | 'unknown';

/** 证据等级：已验证状态轴 / 仅观察 / 未回测 */
export type RiskValidation = 'validated_state' | 'observation' | 'not_backtestable';

export type RiskAxisKey = 'volatility' | 'trend' | 'breadth' | 'volume' | 'leverage' | 'crowding';

export type RiskEpisodeLevel = 'active' | 'watch' | 'release' | 'none';

export interface RiskSubSignal {
  key: string;
  label: string;
  /** 原始读数；null 表示当前不可用 */
  value: number | null;
  unit: string;
  /** 0-100 历史分位；null 表示没有可靠历史基准 */
  percentile: number | null;
  asOf: string | null;
  source: string;
  note?: string;
}

export interface RiskReading {
  key: string;
  name: string;
  /** 0-100 压力强度；null 表示该轴当前不可用 */
  score: number | null;
  /** score 的口径说明，例如「252日分位」「日内合成分」 */
  scoreBasis: string;
  state: RiskState;
  validation: RiskValidation;
  headline: string;
  detail: string;
  asOf: string | null;
  source: string;
  subSignals: RiskSubSignal[];
}

export interface RiskAxis extends RiskReading {
  key: RiskAxisKey;
}

export interface RiskObservation extends RiskReading {
  /** 观察项不进入雷达，固定为 observation / not_backtestable */
  validation: Exclude<RiskValidation, 'validated_state'>;
}

export interface RiskEpisode {
  level: RiskEpisodeLevel;
  title: string;
  detail: string;
  triggers: string[];
  release: string[];
  /** 连续满足压力条件的交易日数（含今天） */
  confirmedDays: number;
}

export interface RiskCoverage {
  available: number;
  total: number;
  missing: string[];
}

export interface RiskHistoryPoint {
  date: string;
  state: RiskState;
  scores: Partial<Record<RiskAxisKey, number | null>>;
}

export interface RiskPayload {
  version: string;
  generatedAt: string;
  session: SessionState;
  sessionLabel: string;
  state: RiskState;
  stateLabel: string;
  summary: string;
  /** 首屏「风险总览」用的一句话状态总结 */
  overview: string;
  /** 风险总览的关注点（0–3 条，按优先级），只描述当前可复核情况 */
  focus: string[];
  coverage: RiskCoverage;
  highAxes: Array<{ key: RiskAxisKey; name: string; score: number | null }>;
  axes: RiskAxis[];
  observations: RiskObservation[];
  episode: RiskEpisode;
  caveats: string[];
  /** 最近 20 个交易日的落盘快照；不足 2 条时前端不绘制轨迹 */
  history: RiskHistoryPoint[];
  source: SourceMeta;
}

export interface RiskValidationRow {
  model: string;
  sample: string;
  metric: string;
  verdict: '通过' | '未通过' | '仅状态' | '观察';
  note: string;
}

/**
 * M0 / M0.5 的真实回测结论，页面底部原样展示。
 * 这些数字来自 .bt/data/risk-*.json，不在运行时重新计算。
 */
export const RISK_VALIDATION_BOARD: RiskValidationRow[] = [
  {
    model: '四轴综合（波动 / 趋势 / 量能 / 杠杆）',
    sample: '沪深300 · 2010-09 ~ 2026-10',
    metric: '-5% AUC 0.564 · lift 1.05',
    verdict: '未通过',
    note: '预警段 lift 0.88；分年 2015/2022 有效，2018/2020 反向',
  },
  {
    model: '波动（20 日已实现波动）',
    sample: '沪深300 · 2010-09 ~ 2026-10',
    metric: '-5% AUC 0.553 · lift 1.01',
    verdict: '仅状态',
    note: '同步指标，不领先；高波动状态内综合 AUC 0.483',
  },
  {
    model: '趋势（60 日回撤 / MA60）',
    sample: '沪深300 · 2010-09 ~ 2026-10',
    metric: 'AUC 0.551 · lift 1.15',
    verdict: '未通过',
    note: '预警段 lift 不稳定，不能单独作为触发条件',
  },
  {
    model: '量能（成交额 / 20 日均额）',
    sample: '沪深300 · 2010-09 ~ 2026-10',
    metric: 'AUC 0.515 · lift 1.01',
    verdict: '未通过',
    note: '无区分度；放量既可能是进攻也可能是出清',
  },
  {
    model: '杠杆（两融余额 / 流通市值）',
    sample: '沪深300 · 2010-03 ~ 2026-11',
    metric: 'AUC 0.516 · lift 0.53',
    verdict: '未通过',
    note: '方向反向：高杠杆日未来回撤反而更低',
  },
  {
    model: '股指期货基差（IF/IC/IM/IH）',
    sample: '2017-01 ~ 2026-11',
    metric: 'ΔAUC -0.059 / -0.034 / -0.007 / -0.053',
    verdict: '未通过',
    note: '四配对全部为负，对波动无增量；深度贴水更像出清',
  },
  {
    model: '信用利差（AAA 10Y − 国债 10Y）',
    sample: '2011-01 ~ 2026-11',
    metric: '-8% AUC 0.504 · lift 1.28 · ΔAUC -0.024',
    verdict: '未通过',
    note: '-10% AUC 0.439，方向不稳，不能进入雷达',
  },
  {
    model: '期权 PCR（IO 样本内）',
    sample: '2021-01 ~ 2026-11',
    metric: '波动+PCR ΔAUC +0.026 · 段 lift 2.05',
    verdict: '观察',
    note: '样本内机械通过，但分年极不稳定（2025/2026 反向）',
  },
  {
    model: '期权 PCR（IO/MO/HO 跨品种样本外）',
    sample: '共同样本 · 2022-12-23 起',
    metric: '0/2 通过 · MO 组合 lift 0.97',
    verdict: '未通过',
    note: '共同样本组合 lift 0.00；PCR 不进入雷达评分',
  },
];

export const RISK_CAVEATS: string[] = [
  '本页只描述当前压力状态，不输出综合风险分，也不承诺预测未来 20 日回撤。',
  '波动、趋势来自沪深300日K，是同步状态指标；回测证明它们能确认压力，但不能领先。',
  '广度、拥挤度尚未落盘完整历史序列，标记为「未回测」，只展示当日读数。',
  '两融与中债为日终披露口径，按最新可得日期滞后使用；期权 PCR 为当日收盘口径。',
  '期货基差、信用利差与 PCR 的验证结论见底部记分牌；未通过项只观察，不参与状态判定。',
];

export const RISK_STATE_LABEL: Record<RiskState, string> = {
  calm: '平静',
  normal: '常态',
  stress: '压力',
  capitulation: '出清',
  unknown: '待补',
};

/** 单轴状态用更中性的「位置」措辞，避免把高杠杆直接说成高风险 */
export const RISK_AXIS_STATE_LABEL: Record<RiskState, string> = {
  calm: '低位',
  normal: '常态',
  stress: '高位',
  capitulation: '极值',
  unknown: '待补',
};

export const RISK_VALIDATION_LABEL: Record<RiskValidation, string> = {
  validated_state: '已验证状态轴',
  observation: '仅观察',
  not_backtestable: '未回测',
};

export function riskStateFromScore(score: number | null): RiskState {
  if (score === null || !Number.isFinite(score)) return 'unknown';
  if (score >= 90) return 'capitulation';
  if (score >= 75) return 'stress';
  if (score >= 40) return 'normal';
  return 'calm';
}

/**
 * 综合状态规则（描述型，不做权重加总）：
 * - 出清：波动分位 ≥90 且 跌停占比 ≥1%
 * - 压力：≥3 个轴进入高位，或 波动 ≥80 且 广度 ≥75，或 波动 ≥85
 * - 平静：高位轴 ≤1
 * - 其余为常态
 */
export function classifyRiskState(input: {
  volatility: number | null;
  breadth: number | null;
  highCount: number;
  limitDownShare: number | null;
}): RiskState {
  const { volatility, breadth, highCount } = input;
  const limitDownShare = input.limitDownShare ?? 0;
  if (volatility === null) return 'unknown';
  if (volatility >= 90 && limitDownShare >= 0.01) return 'capitulation';
  if (highCount >= 3 || (volatility >= 80 && (breadth ?? 0) >= 75) || volatility >= 85) return 'stress';
  if (highCount <= 1) return 'calm';
  return 'normal';
}
