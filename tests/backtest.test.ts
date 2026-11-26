import assert from 'node:assert/strict';
import test from 'node:test';
import {
  averageRank,
  crossSectionIC,
  layerStats,
  neweyWestSE,
  quantileLayers,
  runBacktest,
  spearman,
  summarize,
  type PanelObservation,
} from '@am/contracts';

/* 确定性伪随机，避免测试不稳定 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
}

/** 构造面板：alpha 控制分数与未来收益的真实关系，0 表示完全无关 */
function makePanel(opts: { days: number; assets: number; alpha: number; seed: number }): PanelObservation[] {
  const r = rng(opts.seed);
  const rows: PanelObservation[] = [];
  for (let d = 0; d < opts.days; d++) {
    const date = `D${String(d).padStart(4, '0')}`;
    for (let a = 0; a < opts.assets; a++) {
      const score = gauss(r);
      const forward = opts.alpha * score + gauss(r) * 0.03;
      rows.push({ date, asset: `A${a}`, score, forward });
    }
  }
  return rows;
}

test('平均秩对并列取平均', () => {
  assert.deepEqual(averageRank([10, 20, 20, 30]), [1, 2.5, 2.5, 4]);
  assert.deepEqual(averageRank([1, 1, 1]), [2, 2, 2]);
});

test('Spearman 在完全单调时为 ±1，常数时为 0', () => {
  assert.equal(spearman([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]), 1);
  assert.equal(spearman([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]), -1);
  assert.equal(spearman([1, 2, 3, 4], [5, 5, 5, 5]), 0);
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [1, 3, 2, 4]) - 0.8) < 1e-9);
});

test('Newey-West 的方差膨胀接近 AR(1) 理论值', () => {
  // AR(1) 下长期方差膨胀倍数的解析解为 sqrt((1+ρ)/(1-ρ))
  const r = rng(9);
  const rho = 0.8;
  const series: number[] = [];
  let acc = 0;
  for (let i = 0; i < 4000; i++) {
    acc = rho * acc + gauss(r);
    series.push(acc);
  }
  const naive = summarize(series, 0);
  const adjusted = summarize(series, 40);
  const inflation = Math.abs(naive.t / adjusted.nwT);
  const theoretical = Math.sqrt((1 + rho) / (1 - rho));
  assert.ok(inflation > theoretical * 0.6 && inflation < theoretical * 1.4, `NW 膨胀 ${inflation.toFixed(2)} 应接近理论 ${theoretical.toFixed(2)}`);
});

test('零 alpha 面板不产生预测力', () => {
  const panel = makePanel({ days: 400, assets: 60, alpha: 0, seed: 11 });
  const res = runBacktest(panel, { groups: 5, lag: 5 });
  assert.ok(Math.abs(res.ic.mean) < 0.01, `零 alpha 的 IC 应接近 0，实际 ${res.ic.mean.toFixed(4)}`);
  assert.ok(Math.abs(res.ic.nwT) < 2, `零 alpha 不应显著，实际 t=${res.ic.nwT.toFixed(2)}`);
  assert.ok(Math.abs(res.layer.longShort) < 0.004, `零 alpha 多空应接近 0，实际 ${res.layer.longShort.toFixed(4)}`);
  assert.ok(Math.abs(res.layer.monotonicity) < 0.6, '零 alpha 分层不应单调');
});

test('植入 alpha 时 IC 与分层都能检出', () => {
  const panel = makePanel({ days: 400, assets: 60, alpha: 0.02, seed: 7 });
  const res = runBacktest(panel, { groups: 5, lag: 5 });
  assert.ok(res.ic.mean > 0.3, `植入 alpha 应得到明显正 IC，实际 ${res.ic.mean.toFixed(3)}`);
  assert.ok(res.ic.nwT > 5, '应显著');
  assert.ok(res.layer.means[4] > res.layer.means[0], '最高组收益应高于最低组');
  assert.ok(res.layer.longShort > 0.02, '多空应为正');
  assert.ok(res.layer.monotonicity > 0.9, '分层应单调');
});

test('反向 alpha 得到负 IC 与负多空', () => {
  const panel = makePanel({ days: 300, assets: 40, alpha: -0.02, seed: 3 });
  const res = runBacktest(panel, { groups: 5, lag: 5 });
  assert.ok(res.ic.mean < -0.3);
  assert.ok(res.layer.longShort < -0.02);
  assert.ok(res.layer.means[0] > res.layer.means[4]);
});

test('分层每日样本不足时跳过，不产生假观测', () => {
  const panel: PanelObservation[] = [
    { date: 'D1', asset: 'A', score: 1, forward: 0.01 },
    { date: 'D1', asset: 'B', score: 2, forward: 0.02 },
  ];
  assert.equal(crossSectionIC(panel, 8).length, 0);
  assert.equal(quantileLayers(panel, 5, 10).length, 0);
});

test('IC 序列按日期升序，且 n 等于当日截面数', () => {
  const panel = makePanel({ days: 30, assets: 20, alpha: 0.01, seed: 5 });
  const ic = crossSectionIC(panel, 8);
  assert.equal(ic.length, 30);
  assert.deepEqual(
    ic.map((p) => p.date),
    [...ic.map((p) => p.date)].sort(),
  );
  assert.ok(ic.every((p) => p.n === 20));
});

test('layerStats 在多空恒为 0 时 t 为 0 而不是 NaN', () => {
  const points = [
    { date: 'D1', means: [0, 0, 0, 0, 0], counts: [2, 2, 2, 2, 2] },
    { date: 'D2', means: [0, 0, 0, 0, 0], counts: [2, 2, 2, 2, 2] },
  ];
  const stats = layerStats(points, 2);
  assert.equal(stats.longShort, 0);
  assert.equal(stats.longShortT, 0);
  assert.ok(Number.isFinite(stats.monotonicity));
});

test('neweyWestSE 在 lag=0 时等于朴素标准误', () => {
  const series = [0.1, -0.05, 0.02, 0.08, -0.03, 0.11];
  const nw = neweyWestSE(series, 0);
  const m = series.reduce((a, b) => a + b, 0) / series.length;
  // 与实现同口径：总体方差 / n
  const popVar = series.reduce((a, b) => a + (b - m) ** 2, 0) / series.length;
  const naive = Math.sqrt(popVar / series.length);
  assert.ok(Math.abs(nw - naive) < 1e-12);
  assert.equal(summarize(series, 0).t, summarize(series, 0).nwT);
});
