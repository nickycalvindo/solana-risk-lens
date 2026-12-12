'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/risk');
const samples = require('../fixtures/samples.json');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const market = R.solMarketStats(samples.solMarketChart.prices, -3.2);

test('exitModel follows the constant-product formula on reserve / 2', () => {
  const m = R.exitModel(10000, 1000000); // depth 500,000
  near(m.haircutPct, (10000 / 510000) * 100, 1e-4);
  near(m.realizableUsd, 10000 * 500000 / 510000, 0.01);
  assert.equal(m.modelled, true);
  // Haircut grows with size and shrinks with depth.
  assert.ok(R.exitModel(50000, 1000000).haircutPct > m.haircutPct);
  assert.ok(R.exitModel(10000, 5000000).haircutPct < m.haircutPct);
});

test('TWAP slices keep each slice below 1% impact and improve the exit', () => {
  for (const [v, r] of [[10000, 1000000], [6000, 18000], [250000, 6000000], [1, 1e9]]) {
    const m = R.exitModel(v, r);
    const depth = r / 2;
    const sliceImpact = m.sliceUsd / (depth + m.sliceUsd);
    assert.ok(sliceImpact <= R.MAX_SLICE_IMPACT + 1e-6, `slice impact ${sliceImpact}`);
    if (m.slices > 1) {
      const fewer = (v / (m.slices - 1)) / (depth + v / (m.slices - 1));
      assert.ok(fewer > R.MAX_SLICE_IMPACT - 1e-9, 'slice count is minimal');
    }
    assert.ok(m.twapRealizableUsd >= m.realizableUsd);
    assert.ok(m.twapRealizableUsd <= v);
  }
  assert.equal(R.exitModel(1, 1e9).slices, 1);
});

test('exitModel marks positions without reserve data as unmodelled', () => {
  assert.equal(R.exitModel(1000, null).modelled, false);
  assert.equal(R.exitModel(1000, 0).modelled, false);
  assert.equal(R.exitModel(0, 1000).haircutPct, 0);
});

test('maxValueForHaircut is the inverse of the haircut formula', () => {
  const cap = R.maxValueForHaircut(2000000, 3);
  near(R.exitModel(cap, 2000000).haircutPct, 3, 1e-3);
});

test('tiers: native and liquid staking are Core SOL, stables, liquid DeFi by reserve, long tail otherwise', () => {
  assert.equal(R.tierOf({ mint: 'native', isNative: true }), 'core_sol');
  assert.equal(R.tierOf({ mint: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So' }), 'core_sol');
  assert.equal(R.tierOf({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }), 'stable');
  assert.equal(R.tierOf({ mint: 'x', reserveUsd: 1000000 }), 'liquid_defi');
  assert.equal(R.tierOf({ mint: 'x', reserveUsd: 999999 }), 'long_tail');
  assert.equal(R.tierOf({ mint: 'x', reserveUsd: null }), 'long_tail');
});

test('solMarketStats computes change, volatility and drawdown from daily closes', () => {
  assert.equal(market.source, 'market_chart');
  near(market.change7dPct, (140 / 151.2 - 1) * 100, 0.01);
  assert.equal(market.points.length, 8);
  near(market.maxDrawdownPct, (140 / 153.4 - 1) * 100, 0.01);
  near(market.worstDayPct, (147.0 / 153.4 - 1) * 100, 0.01);
  near(market.annualizedVolPct, market.realizedVolDailyPct * Math.sqrt(365), 0.1);
  assert.equal(market.change24hPct, -3.2);
});

test('solMarketStats falls back to the 24h change when the chart is missing or too short', () => {
  for (const p of [null, [], [[1, 150], [2, 151]], 'rate limited']) {
    const f = R.solMarketStats(p, -4.5);
    assert.equal(f.source, '24h_fallback');
    assert.equal(f.change24hPct, -4.5);
    assert.equal(f.worstDayPct, -4.5);
    assert.equal(f.annualizedVolPct, null);
  }
  assert.equal(R.solMarketStats(null, 2).worstDayPct, 0);
});

test('analyze returns paper, realizable and TWAP values and labels unmodelled value', () => {
  const a = R.analyze(samples.profiles.degen.positions, { solMarket: market });
  assert.equal(a.totalValueUsd, 17770);
  assert.ok(a.exit.realizableUsd < a.exit.paperValueUsd);
  assert.ok(a.exit.twapRealizableUsd > a.exit.realizableUsd);
  near(a.exit.haircutUsd, a.exit.paperValueUsd - a.exit.realizableUsd, 0.02);
  const sol = a.positions.find((p) => p.isNative);
  assert.equal(sol.exit.haircutPct, 0);
  assert.equal(sol.exit.assumedDeep, true);
  const withUnknown = R.analyze([{ mint: 'x', symbol: 'X', amount: 10, priceUsd: 10, reserveUsd: null }]);
  assert.equal(withUnknown.exit.unmodelledUsd, 100);
  assert.equal(withUnknown.exit.realizableUsd, 100);
  assert.ok(withUnknown.positions[0].flags.includes('no_reserve_data'));
});

test('SOL-beta multiplier is the weighted tier beta', () => {
  const a = R.analyze([
    { mint: 'native', symbol: 'SOL', amount: 1, priceUsd: 100, isNative: true },
    { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', amount: 100, priceUsd: 1, reserveUsd: 1e9 },
    { mint: 'a', symbol: 'A', amount: 1, priceUsd: 100, reserveUsd: 5e6 },
    { mint: 'b', symbol: 'B', amount: 1, priceUsd: 100, reserveUsd: 5e4 },
  ]);
  near(a.solBeta.multiplier, 0.25 * 1 + 0.25 * 0 + 0.25 * 1.3 + 0.25 * 2, 0.01);
  assert.deepEqual(a.solBeta.tiers.map((t) => t.weightPct), [25, 25, 25, 25]);
  const beta = a.scenarios.find((s) => s.id === 'sol_beta_10');
  near(beta.pnlPct, -10.75, 0.01); // raw beta 1.075, shown rounded as 1.08
});

test('policy evaluation reports PASS and BREACH per rule', () => {
  const a = R.analyze(samples.profiles.degen.positions);
  assert.deepEqual(a.rules.map((r) => r.status), ['BREACH', 'BREACH', 'BREACH', 'BREACH']);
  const weight = a.rules.find((r) => r.id === 'maxSingleWeightPct');
  assert.deepEqual(weight.offenders, ['BONK']);
  const balanced = R.analyze(samples.profiles.balanced.positions);
  assert.deepEqual(balanced.rules.map((r) => r.status), ['PASS', 'PASS', 'BREACH', 'PASS']);
  assert.deepEqual(balanced.rules.find((r) => r.id === 'minPoolReserveUsd').offenders, ['MICRO']);
  // A looser policy clears the breaches.
  const loose = R.analyze(samples.profiles.balanced.positions, { policy: { minPoolReserveUsd: 50000 } });
  assert.ok(loose.rules.every((r) => r.status === 'PASS'));
});

test('rebalance plan brings every sample profile to all PASS without changing total value', () => {
  for (const [id, prof] of Object.entries(samples.profiles)) {
    const a = R.analyze(prof.positions);
    const plan = a.rebalance;
    assert.ok(plan.after.every((r) => r.status === 'PASS'), `${id}: ${JSON.stringify(plan.after)}`);
    const sold = plan.actions.reduce((s, x) => s + x.sellUsd, 0);
    near(sold, plan.stableAddUsd, 0.05);
    for (const x of plan.actions) {
      assert.ok(x.sellUsd > 0 && x.reasons.length > 0);
      if (x.sellUnits !== null) {
        const p = prof.positions.find((q) => q.mint === x.mint);
        near(x.sellUnits * p.priceUsd, x.sellUsd, 0.01);
      }
    }
  }
  const degen = R.analyze(samples.profiles.degen.positions).rebalance.actions;
  assert.deepEqual(degen.filter((x) => x.action === 'Exit').map((x) => x.symbol).sort(), ['MICRO', 'MOONPUP', 'RUGTAX']);
});

test('rebalance plan satisfies random portfolios and policies', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < 300; i += 1) {
    const positions = [];
    const n = 1 + Math.floor(rnd() * 7);
    for (let k = 0; k < n; k += 1) {
      const kind = rnd();
      if (kind < 0.15) positions.push({ mint: 'native', symbol: 'SOL', amount: rnd() * 100, priceUsd: 140, isNative: true });
      else if (kind < 0.3) positions.push({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', amount: rnd() * 10000, priceUsd: 1, reserveUsd: 2e8 });
      else positions.push({ mint: `m${k}`, symbol: `T${k}`, amount: rnd() * 1e5, priceUsd: rnd() * 2, reserveUsd: rnd() < 0.2 ? null : 10 ** (3 + rnd() * 5) });
    }
    const policy = { maxSingleWeightPct: 5 + rnd() * 60, minStablePct: rnd() * 60, minPoolReserveUsd: rnd() * 300000, maxHaircutPct: 0.5 + rnd() * 8 };
    const a = R.analyze(positions, { policy });
    if (a.empty) continue;
    assert.ok(a.rebalance.after.every((r) => r.status === 'PASS'), JSON.stringify({ positions, policy, after: a.rebalance.after }));
  }
});

test('empty and unpriced wallets give a clear empty state', () => {
  const e = R.analyze([]);
  assert.equal(e.empty, true);
  assert.equal(e.totalValueUsd, 0);
  assert.ok(e.rules.every((r) => r.status === 'N/A'));
  assert.deepEqual(e.rebalance.actions, []);
  const u = R.analyze([{ mint: 'x', symbol: 'X', amount: 5, priceUsd: null }]);
  assert.equal(u.empty, true);
  assert.equal(u.unpricedCount, 1);
  assert.ok(u.positions[0].flags.includes('unpriced'));
});

test('risk score weights and labels stay within bounds', () => {
  const allStable = R.analyze([{ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', amount: 1000, priceUsd: 1, change24h: 0, reserveUsd: 1e9 }]);
  assert.equal(allStable.riskScore, 35); // HHI 1, no volatile, no illiquid, no move
  assert.equal(allStable.riskLabel, 'Moderate');
  const thin = R.analyze([{ mint: 't', symbol: 'T', amount: 1000, priceUsd: 1, change24h: 40, reserveUsd: 5000 }]);
  assert.equal(thin.riskScore, 100);
  assert.equal(thin.riskLabel, 'High');
  assert.deepEqual(thin.positions[0].flags, ['thin_liquidity', 'exit_impact']);
});

test('normalizePolicy falls back to defaults on invalid input and clamps ranges', () => {
  const p = R.normalizePolicy({ maxSingleWeightPct: 'abc', minStablePct: -5, maxHaircutPct: 500, minPoolReserveUsd: 25000 });
  assert.equal(p.maxSingleWeightPct, 35);
  assert.equal(p.minStablePct, 15);
  assert.equal(p.maxHaircutPct, 99);
  assert.equal(p.minPoolReserveUsd, 25000);
  assert.deepEqual(R.normalizePolicy(), R.DEFAULT_POLICY);
});

test('sizePosition applies the liquidity cap and reports entry impact', () => {
  const s = R.sizePosition({ portfolioUsd: 10000, riskPct: 1, stopPct: 10, reserveUsd: 20000 });
  assert.equal(s.uncappedUsd, 1000);
  assert.equal(s.sizeUsd, 400);
  assert.equal(s.cappedByLiquidity, true);
  assert.ok(s.estEntryImpactPct > 0);
  const free = R.sizePosition({ portfolioUsd: 10000, riskPct: 1, stopPct: 10, reserveUsd: null });
  assert.equal(free.sizeUsd, 1000);
  assert.equal(free.estEntryImpactPct, null);
  assert.throws(() => R.sizePosition({ portfolioUsd: 0, riskPct: 1, stopPct: 1 }), RangeError);
});
