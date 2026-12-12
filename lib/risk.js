/*
 * Solana Risk Lens analytics. Pure functions with no I/O, shared by the Node server
 * and the browser (served at /shared/risk.js) so both always compute the same numbers.
 * Every model output here is an estimate; assumptions are documented next to each model and in the README.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RiskLens = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Mainnet mints treated as USD stablecoins.
  const STABLE_MINTS = new Set([
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
    '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  ]);
  // Wrapped SOL and liquid staking tokens that track SOL closely.
  const CORE_SOL_MINTS = new Set([
    'So11111111111111111111111111111111111111112', // WSOL
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', // mSOL
  ]);

  const THIN_RESERVE_USD = 100000;     // pool reserve below this is thin liquidity
  const EXIT_IMPACT_SHARE = 0.02;      // position above 2% of pool reserve is hard to exit
  const MAX_SLICE_IMPACT = 0.01;       // TWAP target: price impact per slice below 1%
  const LIQUID_DEFI_RESERVE_USD = 1000000;

  // Assumed SOL betas per tier. These are heuristics, not regressions (see README).
  const TIERS = {
    core_sol: { label: 'Core SOL', beta: 1.0 },
    stable: { label: 'Stablecoins', beta: 0 },
    liquid_defi: { label: 'Liquid DeFi', beta: 1.3 },
    long_tail: { label: 'Long-Tail Micro-Cap', beta: 2.0 },
  };

  const DEFAULT_POLICY = { maxSingleWeightPct: 35, minStablePct: 15, minPoolReserveUsd: 100000, maxHaircutPct: 3 };

  const SCENARIOS = [
    { id: 'sol_down_20', label: 'SOL -20%, other volatile tokens -30%', sol: -0.20, volatile: -0.30, stable: 0 },
    { id: 'deep_drawdown', label: 'All volatile tokens -50%', sol: -0.50, volatile: -0.50, stable: 0 },
    { id: 'stable_depeg', label: 'Stablecoins -5% (depeg)', sol: 0, volatile: 0, stable: -0.05 },
  ];

  const EPS = 1e-9;

  function round(n, d = 2) {
    const f = 10 ** d;
    return Math.round(n * f) / f;
  }
  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  /**
   * Constant-product exit model (estimate).
   * Assumptions: the CoinGecko total pool reserve is treated as one x*y=k pool split 50/50, so the
   * token side holds depth = reserve / 2 in USD. Selling a position worth v at the current price returns
   * v * depth / (depth + v). Swap fees, concentrated liquidity, routing and other venues are ignored.
   * TWAP: slices are sized so each slice moves the price less than 1%, assuming arbitrage refills the
   * pool between slices.
   */
  function exitModel(valueUsd, reserveUsd) {
    if (!(valueUsd > 0)) return { modelled: true, haircutPct: 0, realizableUsd: 0, slices: 0, sliceUsd: 0, twapRealizableUsd: 0 };
    if (!isNum(reserveUsd) || reserveUsd <= 0) return { modelled: false, haircutPct: null, realizableUsd: null, slices: null, sliceUsd: null, twapRealizableUsd: null };
    const depth = reserveUsd / 2;
    const haircut = valueUsd / (depth + valueUsd);
    const maxSlice = (depth * MAX_SLICE_IMPACT) / (1 - MAX_SLICE_IMPACT);
    const slices = Math.max(1, Math.ceil(valueUsd / maxSlice - EPS));
    const sliceUsd = valueUsd / slices;
    return {
      modelled: true,
      haircutPct: round(haircut * 100, 4),
      realizableUsd: round(valueUsd * (1 - haircut)),
      slices,
      sliceUsd: round(sliceUsd),
      twapRealizableUsd: round((valueUsd * depth) / (depth + sliceUsd)),
    };
  }

  /** Largest position value whose single-trade haircut stays at or below maxHaircutPct. */
  function maxValueForHaircut(reserveUsd, maxHaircutPct) {
    const h = maxHaircutPct / 100;
    return (reserveUsd / 2) * (h / (1 - h));
  }

  function tierOf(p) {
    if (STABLE_MINTS.has(p.mint)) return 'stable';
    if (p.isNative || CORE_SOL_MINTS.has(p.mint)) return 'core_sol';
    if (isNum(p.reserveUsd) && p.reserveUsd >= LIQUID_DEFI_RESERVE_USD) return 'liquid_defi';
    return 'long_tail';
  }

  /**
   * SOL market statistics from CoinGecko /coins/solana/market_chart daily prices ([timestamp_ms, price]).
   * With fewer than 3 points it falls back to the 24h change only.
   */
  function solMarketStats(prices, fallbackChange24h) {
    const pts = Array.isArray(prices) ? prices.filter((p) => Array.isArray(p) && isNum(p[0]) && isNum(p[1]) && p[1] > 0) : [];
    if (pts.length < 3) {
      return {
        source: '24h_fallback', points: [], change7dPct: null, realizedVolDailyPct: null, annualizedVolPct: null,
        maxDrawdownPct: null, worstDayPct: isNum(fallbackChange24h) ? round(Math.min(0, fallbackChange24h)) : null,
        change24hPct: isNum(fallbackChange24h) ? round(fallbackChange24h) : null,
      };
    }
    const rets = [];
    for (let i = 1; i < pts.length; i += 1) rets.push(Math.log(pts[i][1] / pts[i - 1][1]));
    const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
    const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
    const sd = Math.sqrt(variance);
    let peak = pts[0][1];
    let mdd = 0;
    for (const [, p] of pts) {
      peak = Math.max(peak, p);
      mdd = Math.min(mdd, p / peak - 1);
    }
    const simple = rets.map((r) => Math.exp(r) - 1);
    return {
      source: 'market_chart',
      points: pts.map(([t, p]) => [t, p]),
      change7dPct: round((pts[pts.length - 1][1] / pts[0][1] - 1) * 100),
      realizedVolDailyPct: round(sd * 100),
      annualizedVolPct: round(sd * Math.sqrt(365) * 100),
      maxDrawdownPct: round(mdd * 100),
      worstDayPct: round(Math.min(...simple) * 100),
      change24hPct: isNum(fallbackChange24h) ? round(fallbackChange24h) : round(simple[simple.length - 1] * 100),
    };
  }

  function normalizePolicy(policy) {
    const p = { ...DEFAULT_POLICY, ...(policy || {}) };
    for (const k of Object.keys(DEFAULT_POLICY)) {
      const v = Number(p[k]);
      p[k] = Number.isFinite(v) && v >= 0 ? v : DEFAULT_POLICY[k];
    }
    p.maxSingleWeightPct = Math.min(100, Math.max(1, p.maxSingleWeightPct));
    p.minStablePct = Math.min(99, p.minStablePct);
    p.maxHaircutPct = Math.min(99, Math.max(0.01, p.maxHaircutPct));
    return p;
  }

  /** Rule checks on a set of rows ({ mint, symbol, valueUsd, tier, reserveUsd }) valued at paper prices. */
  function evaluatePolicy(rows, policy) {
    const pol = normalizePolicy(policy);
    const total = rows.reduce((s, r) => s + r.valueUsd, 0);
    if (!(total > 0)) {
      return Object.keys(DEFAULT_POLICY).map((id) => ({ id, status: 'N/A', actual: null, limit: pol[id], offenders: [] }));
    }
    const live = rows.filter((r) => r.valueUsd > 0.005);
    const volatile = live.filter((r) => r.tier !== 'stable');
    const weights = volatile.map((r) => ({ symbol: r.symbol, mint: r.mint, pct: (r.valueUsd / total) * 100 }));
    const maxW = weights.length ? Math.max(...weights.map((w) => w.pct)) : 0;
    const stablePct = (live.filter((r) => r.tier === 'stable').reduce((s, r) => s + r.valueUsd, 0) / total) * 100;
    const thin = volatile.filter((r) => r.tier !== 'core_sol' && isNum(r.reserveUsd) && r.reserveUsd < pol.minPoolReserveUsd);
    const unverified = volatile.filter((r) => r.tier !== 'core_sol' && !isNum(r.reserveUsd));
    // Raw (unrounded) haircut so a position sized exactly at the cap is not flagged by rounding.
    const haircuts = volatile
      .filter((r) => isNum(r.reserveUsd) && r.reserveUsd > 0)
      .map((r) => ({ r, pct: (r.valueUsd / (r.reserveUsd / 2 + r.valueUsd)) * 100 }));
    const maxHc = haircuts.length ? Math.max(...haircuts.map((x) => x.pct)) : 0;
    return [
      {
        id: 'maxSingleWeightPct', label: 'Max single asset weight (non-stable)', limit: pol.maxSingleWeightPct, actual: round(maxW),
        status: maxW <= pol.maxSingleWeightPct + 1e-6 ? 'PASS' : 'BREACH',
        offenders: weights.filter((w) => w.pct > pol.maxSingleWeightPct + 1e-6).map((w) => w.symbol),
      },
      {
        id: 'minStablePct', label: 'Min stablecoin buffer', limit: pol.minStablePct, actual: round(stablePct),
        status: stablePct + 1e-6 >= pol.minStablePct ? 'PASS' : 'BREACH', offenders: [],
      },
      {
        id: 'minPoolReserveUsd', label: 'Min pool reserve per token', limit: pol.minPoolReserveUsd,
        actual: thin.length ? round(Math.min(...thin.map((r) => r.reserveUsd)), 0) : null,
        status: thin.length ? 'BREACH' : 'PASS', offenders: thin.map((r) => r.symbol), unverified: unverified.map((r) => r.symbol),
      },
      {
        id: 'maxHaircutPct', label: 'Max liquidation haircut per position (est.)', limit: pol.maxHaircutPct, actual: round(maxHc),
        status: maxHc <= pol.maxHaircutPct + 1e-6 ? 'PASS' : 'BREACH',
        offenders: haircuts.filter((x) => x.pct > pol.maxHaircutPct + 1e-6).map((x) => x.r.symbol),
      },
    ];
  }

  /**
   * Rebalance plan that satisfies every rule, valued at paper prices (total value is unchanged; proceeds go to stablecoins).
   * Order: cap single weights, exit tokens below the reserve floor, shrink positions above the haircut cap,
   * then sell pro rata from the remaining volatile positions until the stablecoin buffer is met.
   */
  function buildRebalancePlan(rows, policy) {
    const pol = normalizePolicy(policy);
    const total = rows.reduce((s, r) => s + r.valueUsd, 0);
    if (!(total > 0)) return { actions: [], stableAddUsd: 0, after: evaluatePolicy([], pol), feasible: true };

    const plan = rows.map((r) => ({ ...r, target: r.valueUsd, reasons: [] }));
    for (const r of plan) {
      if (r.tier === 'stable' || !(r.valueUsd > 0)) continue;
      const capW = (pol.maxSingleWeightPct / 100) * total;
      if (r.target > capW + 1e-6) { r.target = capW; r.reasons.push('maxSingleWeightPct'); }
      if (r.tier !== 'core_sol' && isNum(r.reserveUsd) && r.reserveUsd < pol.minPoolReserveUsd) { r.target = 0; r.reasons.push('minPoolReserveUsd'); }
      if (isNum(r.reserveUsd) && r.reserveUsd > 0 && r.target > 0) {
        const capH = maxValueForHaircut(r.reserveUsd, pol.maxHaircutPct);
        if (r.target > capH + 1e-6) { r.target = capH; r.reasons.push('maxHaircutPct'); }
      }
    }
    const stableNow = plan.filter((r) => r.tier === 'stable').reduce((s, r) => s + r.valueUsd, 0);
    let sold = plan.reduce((s, r) => s + (r.valueUsd - r.target), 0);
    const need = (pol.minStablePct / 100) * total - (stableNow + sold);
    if (need > 1e-6) {
      const pool = plan.filter((r) => r.tier !== 'stable' && r.target > 0);
      const base = pool.reduce((s, r) => s + r.target, 0);
      for (const r of pool) {
        const cut = Math.min(r.target, (need * r.target) / base);
        r.target -= cut;
        if (cut > 0.005) r.reasons.push('minStablePct');
      }
      sold = plan.reduce((s, r) => s + (r.valueUsd - r.target), 0);
    }

    const actions = plan
      .filter((r) => r.valueUsd - r.target > 0.005)
      .map((r) => {
        const sellUsd = r.valueUsd - r.target;
        const m = exitModel(sellUsd, r.reserveUsd);
        return {
          mint: r.mint, symbol: r.symbol, action: r.target <= 0.005 ? 'Exit' : 'Reduce',
          sellUsd: round(sellUsd), sellUnits: isNum(r.priceUsd) && r.priceUsd > 0 ? sellUsd / r.priceUsd : null,
          targetUsd: round(Math.max(0, r.target)), targetWeightPct: round((Math.max(0, r.target) / total) * 100),
          reasons: [...new Set(r.reasons)], slices: m.modelled ? m.slices : null, estHaircutPct: m.modelled ? m.haircutPct : null,
        };
      })
      .sort((a, b) => b.sellUsd - a.sellUsd);

    const afterRows = plan.map((r) => ({ ...r, valueUsd: Math.max(0, r.target) }));
    afterRows.push({ mint: 'stable-buffer', symbol: 'Stablecoins (added)', tier: 'stable', valueUsd: sold, reserveUsd: null });
    return { actions, stableAddUsd: round(sold), after: evaluatePolicy(afterRows, pol), feasible: true };
  }

  /**
   * positions: [{ mint, symbol, amount, priceUsd|null, change24h|null, reserveUsd|null, volume24hUsd|null, isNative }]
   * options: { policy, solMarket } where solMarket is the output of solMarketStats.
   */
  function analyze(positions, options = {}) {
    const policy = normalizePolicy(options.policy);
    const rows = (positions || []).map((p) => {
      const priced = isNum(p.priceUsd);
      const valueUsd = priced ? p.amount * p.priceUsd : 0;
      return { ...p, priced, valueUsd, isStable: STABLE_MINTS.has(p.mint), tier: tierOf(p) };
    });
    const total = rows.reduce((s, r) => s + r.valueUsd, 0);
    const priced = rows.filter((r) => r.priced && r.valueUsd > 0);

    for (const r of rows) {
      r.weight = total > 0 ? r.valueUsd / total : 0;
      r.flags = [];
      if (!r.priced) r.flags.push('unpriced');
      if (r.priced && !r.isNative && !r.isStable && isNum(r.reserveUsd)) {
        if (r.reserveUsd < THIN_RESERVE_USD) r.flags.push('thin_liquidity');
        if (r.reserveUsd > 0 && r.valueUsd / r.reserveUsd > EXIT_IMPACT_SHARE) r.flags.push('exit_impact');
      }
      // Native SOL has no pool figure; it is treated as deep liquidity (haircut 0) by assumption.
      r.exit = r.isNative && r.priced ? { ...exitModel(r.valueUsd, Infinity), modelled: true, assumedDeep: true, haircutPct: 0, realizableUsd: round(r.valueUsd), slices: r.valueUsd > 0 ? 1 : 0, sliceUsd: round(r.valueUsd), twapRealizableUsd: round(r.valueUsd) } : exitModel(r.valueUsd, r.reserveUsd);
      if (r.priced && r.valueUsd > 0 && !r.exit.modelled) r.flags.push('no_reserve_data');
    }
    rows.sort((a, b) => b.valueUsd - a.valueUsd);

    const hhi = priced.reduce((s, r) => s + r.weight ** 2, 0);
    const stableShare = priced.filter((r) => r.isStable).reduce((s, r) => s + r.weight, 0);
    const illiquidShare = priced.filter((r) => r.flags.includes('thin_liquidity') || r.flags.includes('exit_impact')).reduce((s, r) => s + r.weight, 0);
    const withChange = priced.filter((r) => isNum(r.change24h));
    const changeWeight = withChange.reduce((s, r) => s + r.weight, 0);
    const weightedChange24h = changeWeight > 0 ? withChange.reduce((s, r) => s + r.weight * r.change24h, 0) / changeWeight : null;
    const topShare = priced.length ? Math.max(...priced.map((r) => r.weight)) : 0;

    // Risk score 0 to 100 (weights documented in the README).
    const moveShare = weightedChange24h === null ? 0 : Math.min(1, Math.abs(weightedChange24h) / 20);
    const score = total > 0 ? 100 * (0.35 * hhi + 0.30 * (1 - stableShare) + 0.25 * illiquidShare + 0.10 * moveShare) : 0;
    const riskScore = Math.round(Math.min(100, Math.max(0, score)));
    const riskLabel = riskScore < 30 ? 'Low' : riskScore < 60 ? 'Moderate' : 'High';

    // Exit value: unmodelled positions are counted at paper value and reported separately.
    const modelledRows = priced.filter((r) => r.exit.modelled);
    const unmodelledUsd = priced.filter((r) => !r.exit.modelled).reduce((s, r) => s + r.valueUsd, 0);
    const realizable = modelledRows.reduce((s, r) => s + r.exit.realizableUsd, 0) + unmodelledUsd;
    const twapRealizable = modelledRows.reduce((s, r) => s + r.exit.twapRealizableUsd, 0) + unmodelledUsd;

    // SOL beta from tier assumptions.
    const beta = priced.reduce((s, r) => s + r.weight * TIERS[r.tier].beta, 0);
    const tiers = Object.keys(TIERS).map((id) => {
      const inTier = priced.filter((r) => r.tier === id);
      const w = inTier.reduce((s, r) => s + r.weight, 0);
      return { id, label: TIERS[id].label, assumedBeta: TIERS[id].beta, weightPct: round(w * 100), valueUsd: round(inTier.reduce((s, r) => s + r.valueUsd, 0)), count: inTier.length };
    });
    const sol = options.solMarket || null;

    const scenarios = SCENARIOS.map((s) => {
      const pnl = priced.reduce((acc, r) => {
        const shock = r.isStable ? s.stable : r.tier === 'core_sol' ? s.sol : s.volatile;
        return acc + r.valueUsd * shock;
      }, 0);
      return { id: s.id, label: s.label, pnlUsd: round(pnl), pnlPct: total > 0 ? round((pnl / total) * 100) : 0 };
    });
    const betaShock = -0.10;
    scenarios.push({ id: 'sol_beta_10', label: 'SOL -10%, tokens move by tier beta (est.)', pnlUsd: round(total * beta * betaShock), pnlPct: round(beta * betaShock * 100) });
    if (sol && isNum(sol.worstDayPct)) {
      scenarios.push({ id: 'sol_worst_day', label: `Repeat of SOL worst day in window (${sol.worstDayPct.toFixed(2)}%) x beta (est.)`, pnlUsd: round(total * beta * sol.worstDayPct / 100), pnlPct: round(beta * sol.worstDayPct) });
    }

    const policyRows = rows.map((r) => ({ mint: r.mint, symbol: r.symbol, valueUsd: r.valueUsd, priceUsd: r.priceUsd, tier: r.tier, reserveUsd: r.reserveUsd }));

    return {
      totalValueUsd: round(total),
      positionCount: rows.length,
      pricedCount: priced.length,
      unpricedCount: rows.filter((r) => !r.priced).length,
      empty: !(total > 0),
      hhi: round(hhi, 4),
      effectivePositions: hhi > 0 ? round(1 / hhi, 2) : 0,
      topShare: round(topShare * 100),
      stableShare: round(stableShare * 100),
      illiquidShare: round(illiquidShare * 100),
      weightedChange24h: weightedChange24h === null ? null : round(weightedChange24h),
      riskScore,
      riskLabel,
      exit: {
        paperValueUsd: round(total),
        realizableUsd: round(realizable),
        haircutUsd: round(total - realizable),
        haircutPct: total > 0 ? round(((total - realizable) / total) * 100) : 0,
        twapRealizableUsd: round(twapRealizable),
        twapHaircutPct: total > 0 ? round(((total - twapRealizable) / total) * 100) : 0,
        unmodelledUsd: round(unmodelledUsd),
      },
      solBeta: { multiplier: round(beta, 2), tiers, market: sol },
      policy,
      rules: evaluatePolicy(policyRows, policy),
      rebalance: buildRebalancePlan(policyRows, policy),
      scenarios,
      positions: rows.map((r) => ({
        mint: r.mint,
        symbol: r.symbol,
        amount: r.amount,
        isNative: Boolean(r.isNative),
        priceUsd: r.priced ? r.priceUsd : null,
        valueUsd: round(r.valueUsd),
        weightPct: round(r.weight * 100),
        change24h: isNum(r.change24h) ? round(r.change24h) : null,
        reserveUsd: isNum(r.reserveUsd) ? round(r.reserveUsd, 0) : null,
        volume24hUsd: isNum(r.volume24hUsd) ? round(r.volume24hUsd, 0) : null,
        isStable: r.isStable,
        tier: r.tier,
        tierLabel: TIERS[r.tier].label,
        exit: r.exit,
        flags: r.flags,
      })),
    };
  }

  /**
   * Fixed fractional sizing with a liquidity cap.
   * size = portfolio * riskPct / stopPct, capped at 2% of the pool reserve when the reserve is known.
   */
  function sizePosition({ portfolioUsd, riskPct, stopPct, reserveUsd }) {
    if (!(portfolioUsd > 0) || !(riskPct > 0) || !(stopPct > 0)) {
      throw new RangeError('portfolioUsd, riskPct and stopPct must be positive numbers');
    }
    const raw = (portfolioUsd * (riskPct / 100)) / (stopPct / 100);
    const cap = isNum(reserveUsd) && reserveUsd > 0 ? reserveUsd * EXIT_IMPACT_SHARE : null;
    const size = cap === null ? raw : Math.min(raw, cap);
    const entry = exitModel(size, reserveUsd);
    return {
      sizeUsd: round(size),
      uncappedUsd: round(raw),
      maxLossUsd: round(size * (stopPct / 100)),
      cappedByLiquidity: cap !== null && raw > cap,
      estEntryImpactPct: entry.modelled ? entry.haircutPct : null,
      slices: entry.modelled ? entry.slices : null,
    };
  }

  return {
    analyze, sizePosition, exitModel, maxValueForHaircut, evaluatePolicy, buildRebalancePlan, solMarketStats, normalizePolicy, tierOf,
    STABLE_MINTS, CORE_SOL_MINTS, TIERS, DEFAULT_POLICY, THIN_RESERVE_USD, EXIT_IMPACT_SHARE, MAX_SLICE_IMPACT,
  };
}));
