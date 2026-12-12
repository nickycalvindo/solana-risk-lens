'use strict';
/* global RiskLens */

(function () {
  const $ = (id) => document.getElementById(id);
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
  const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const num = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
  const num2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  const ATTRIBUTION_TEXT = 'Data provided by CoinGecko';
  const ATTRIBUTION_URL = 'https://www.coingecko.com';
  const FLAG_TEXT = {
    unpriced: ['No price', 'neutral'],
    thin_liquidity: ['Thin pool', 'warn'],
    exit_impact: ['Exit impact', 'risk'],
    no_reserve_data: ['No reserve data', 'neutral'],
  };
  const REASON_TEXT = {
    maxSingleWeightPct: 'Weight cap',
    minPoolReserveUsd: 'Below reserve floor',
    maxHaircutPct: 'Haircut cap',
    minStablePct: 'Stable buffer',
  };
  const STATUS_CLASS = { PASS: 'pass', BREACH: 'risk', 'N/A': 'neutral', CAUTION: 'warn', 'HIGH RISK': 'risk' };

  let current = null;      // last /api/portfolio response
  let analysis = null;     // analysis recomputed in the browser with the current policy
  let lastToken = null;
  let serverHasKey = false;
  let policy = { ...RiskLens.DEFAULT_POLICY };

  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (text !== undefined && text !== null) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }
  function td(text, cls) { return el('td', text, cls); }
  function badge(text, kind) { return el('span', text, `badge ${kind}`); }
  function pct(v, signed) {
    if (v === null || v === undefined || Number.isNaN(v)) return 'n/a';
    return `${signed && v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  }
  function money(v) { return v === null || v === undefined ? 'n/a' : usd.format(v); }
  function price(v) {
    if (v === null || v === undefined) return 'n/a';
    if (v !== 0 && Math.abs(v) < 0.01) return `$${v.toPrecision(3)}`;
    return usd.format(v);
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function setStatus(node, msg, kind) {
    node.textContent = msg || '';
    node.className = `status${kind ? ` ${kind}` : ''}`;
  }
  function isAddress(s) {
    // Light client check; the server does the full base58 to 32-byte validation.
    return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  }
  async function getJson(path) {
    const res = await fetch(path);
    let data = {};
    try { data = await res.json(); } catch (e) { /* non-JSON error */ }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  /* Theme */
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    const btn = $('themeToggle');
    btn.textContent = t === 'dark' ? 'Light Report' : 'Dark Terminal';
    btn.setAttribute('aria-pressed', String(t === 'light'));
    try { localStorage.setItem('srl-theme', t); } catch (e) { /* storage blocked */ }
  }
  $('themeToggle').addEventListener('click', () => {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');

  /* Tabs */
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  function selectTab(tab) {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    }
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(t));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      selectTab(next);
      next.focus();
    });
  });
  function tabById(id) { return tabs.find((t) => t.id === `tab-${id}`); }

  /* Policy inputs */
  const policyInputs = { maxSingleWeightPct: 'pMaxW', minStablePct: 'pMinS', minPoolReserveUsd: 'pMinR', maxHaircutPct: 'pMaxH' };
  function writePolicyInputs() {
    for (const [k, id] of Object.entries(policyInputs)) $(id).value = policy[k];
  }
  function readPolicyInputs() {
    const raw = {};
    for (const [k, id] of Object.entries(policyInputs)) raw[k] = Number($(id).value);
    policy = RiskLens.normalizePolicy(raw);
  }
  for (const id of Object.values(policyInputs)) {
    $(id).addEventListener('input', () => { readPolicyInputs(); recompute(); });
  }
  $('policyReset').addEventListener('click', () => { policy = { ...RiskLens.DEFAULT_POLICY }; writePolicyInputs(); recompute(); });
  writePolicyInputs();

  function recompute() {
    if (!current) return;
    analysis = RiskLens.analyze(current.rawPositions, { policy, solMarket: current.solBeta && current.solBeta.market });
    renderAll();
  }

  /* Rendering */
  function renderMeta() {
    const meta = $('resMeta');
    clear(meta);
    const srcKind = current.source === 'sample' ? 'info' : 'pass';
    meta.append(badge(current.source === 'sample' ? 'Sample data' : 'Live data', srcKind));
    if (current.dataMode === 'fallback') meta.append(badge('Fallback mode', 'warn'));
    meta.append(el('span', `As of ${new Date(current.asOf).toLocaleString()}`));
    if (current.rpcHost) meta.append(el('span', `RPC ${current.rpcHost}`));
    meta.append(el('span', `${analysis.positionCount} positions, ${analysis.unpricedCount} unpriced`));
    $('resTitle').textContent = current.profileLabel ? `Sample wallet: ${current.profileLabel}` : 'Wallet analysis';
    const notes = [current.profileDescription, current.note, current.truncated ? 'Only the first 90 token accounts were analysed.' : null].filter(Boolean);
    $('resNote').hidden = notes.length === 0;
    $('resNote').className = `notice${current.dataMode === 'fallback' || analysis.empty ? ' warn' : ''}`;
    $('resNote').textContent = notes.join(' ');
  }

  function renderKpis() {
    const a = analysis;
    $('kPaper').textContent = usd0.format(a.exit.paperValueUsd);
    $('kReal').textContent = usd0.format(a.exit.realizableUsd);
    $('kHaircut').textContent = `Liquidation haircut ${pct(a.exit.haircutPct)} (${usd0.format(a.exit.haircutUsd)}) if every position is sold at once.`;
    $('kTwap').textContent = `With TWAP slicing: ${usd0.format(a.exit.twapRealizableUsd)}, haircut ${pct(a.exit.twapHaircutPct)}.${a.exit.unmodelledUsd > 0 ? ` ${usd0.format(a.exit.unmodelledUsd)} has no reserve data and is counted at paper value.` : ''}`;
    $('kScore').textContent = String(a.riskScore);
    const lvl = a.riskLabel.toLowerCase();
    const lab = $('kLabel');
    clear(lab);
    lab.append(badge(a.riskLabel, lvl === 'low' ? 'pass' : lvl === 'moderate' ? 'warn' : 'risk'));
    const fill = $('meterFill');
    fill.setAttribute('stroke-dasharray', `${a.riskScore} 100`);
    fill.setAttribute('class', `fill ${lvl}`);
    $('kScoreSub').textContent = `Top position ${pct(a.topShare)}, effective positions ${num2.format(a.effectivePositions)}, illiquid ${pct(a.illiquidShare)}.`;
    $('kBeta').textContent = `${a.solBeta.multiplier.toFixed(2)}x`;
    $('kBetaSub').textContent = 'Weighted tier beta';
    $('kStable').textContent = pct(a.stableShare);
    $('kStableSub').textContent = `Policy minimum ${pct(a.policy.minStablePct)}.`;
  }

  function renderRules(body, rules, withOffenders) {
    clear(body);
    for (const r of rules) {
      const tr = el('tr');
      if (r.status === 'BREACH') tr.className = 'breach';
      tr.append(td(r.label || r.id));
      const isUsd = r.id === 'minPoolReserveUsd';
      tr.append(td(isUsd ? usd0.format(r.limit) : pct(r.limit), 'num'));
      tr.append(td(r.actual === null ? (isUsd ? 'none below' : 'n/a') : isUsd ? usd0.format(r.actual) : pct(r.actual), 'num'));
      const st = td();
      st.append(badge(r.status, STATUS_CLASS[r.status] || 'neutral'));
      tr.append(st);
      if (withOffenders) {
        const parts = [];
        if (r.offenders && r.offenders.length) parts.push(r.offenders.join(', '));
        if (r.unverified && r.unverified.length) parts.push(`unverified reserve: ${r.unverified.join(', ')}`);
        tr.append(td(parts.join('; ') || '-'));
      }
      body.append(tr);
    }
  }

  function renderSol() {
    const m = analysis.solBeta.market;
    const svg = $('spark');
    clear(svg);
    const stats = $('solStats');
    clear(stats);
    const ns = 'http://www.w3.org/2000/svg';
    if (m && m.points && m.points.length > 1) {
      const ps = m.points.map((p) => p[1]);
      const lo = Math.min(...ps);
      const hi = Math.max(...ps);
      const span = hi - lo || 1;
      const xy = ps.map((p, i) => [8 + (i * 284) / (ps.length - 1), 82 - ((p - lo) / span) * 72]);
      const base = document.createElementNS(ns, 'line');
      base.setAttribute('x1', '0'); base.setAttribute('x2', '300'); base.setAttribute('y1', '86'); base.setAttribute('y2', '86');
      base.setAttribute('class', 'base');
      svg.append(base);
      const line = document.createElementNS(ns, 'polyline');
      line.setAttribute('points', xy.map((q) => q.map((v) => v.toFixed(1)).join(',')).join(' '));
      line.setAttribute('class', 'line');
      svg.append(line);
      for (const [x, y] of xy) {
        const c = document.createElementNS(ns, 'circle');
        c.setAttribute('cx', x.toFixed(1)); c.setAttribute('cy', y.toFixed(1)); c.setAttribute('r', '2.5'); c.setAttribute('class', 'dot');
        svg.append(c);
      }
    }
    const rows = [
      ['7d change', pct(m && m.change7dPct, true)],
      ['24h change', pct(m && m.change24hPct, true)],
      ['Realized vol (daily)', pct(m && m.realizedVolDailyPct)],
      ['Annualized vol (est.)', pct(m && m.annualizedVolPct)],
      ['Max drawdown', pct(m && m.maxDrawdownPct)],
      ['Worst day', pct(m && m.worstDayPct)],
    ];
    for (const [k, v] of rows) {
      const d = el('div');
      d.append(el('span', k, 'muted'), el('span', v, 'num'));
      stats.append(d);
    }
    const src = !m ? 'No SOL market data.' : m.source === 'market_chart'
      ? 'Source: CoinGecko /coins/solana/market_chart, 7 daily points. Volatility from so few points is a rough estimate.'
      : m.source === 'sample' ? 'Sample SOL series (illustrative, not live).'
        : 'market_chart unavailable or rate limited; showing the 24h change only.';
    $('solSource').textContent = src;
  }

  function renderTiers() {
    const box = $('tiers');
    clear(box);
    for (const t of analysis.solBeta.tiers) {
      const row = el('div', null, 'tier-row');
      const name = el('div');
      name.append(el('span', t.label), el('span', `beta ${t.assumedBeta.toFixed(1)}, ${t.count} pos.`, 'sub'));
      const bar = el('div', null, 'bar');
      const fill = el('span');
      fill.style.width = `${Math.min(100, t.weightPct)}%`;
      bar.append(fill);
      row.append(name, bar, el('div', pct(t.weightPct), 'num'));
      box.append(row);
    }
  }

  function renderPositions() {
    const body = $('posBody');
    clear(body);
    for (const p of analysis.positions) {
      const tr = el('tr');
      const tok = td();
      tok.append(el('span', p.symbol, 'sym'), el('span', p.isNative ? 'native' : `${p.mint.slice(0, 4)}..${p.mint.slice(-4)}`, 'sub mono'));
      tr.append(tok, td(p.tierLabel));
      tr.append(td(num.format(p.amount), 'num'), td(price(p.priceUsd), 'num'), td(money(p.valueUsd), 'num'), td(pct(p.weightPct), 'num'));
      tr.append(td(pct(p.change24h, true), 'num'), td(p.reserveUsd === null ? (p.isNative ? 'deep (assumed)' : 'n/a') : usd0.format(p.reserveUsd), 'num'));
      const ex = p.exit;
      tr.append(td(ex.modelled ? pct(ex.haircutPct) : 'n/a', 'num'), td(ex.modelled ? money(ex.realizableUsd) : 'n/a', 'num'), td(ex.modelled ? String(ex.slices) : 'n/a', 'num'));
      const fl = td();
      const wrap = el('div', null, 'flags');
      for (const f of p.flags) {
        const [txt, kind] = FLAG_TEXT[f] || [f, 'neutral'];
        wrap.append(badge(txt, kind));
      }
      fl.append(wrap);
      tr.append(fl);
      const act = td();
      if (!p.isNative) {
        const b = el('button', 'Inspect', 'sm');
        b.type = 'button';
        b.addEventListener('click', () => { $('mint').value = p.mint; selectTab(tabById('inspector')); runCheck(p.mint); });
        act.append(b);
      }
      tr.append(act);
      body.append(tr);
    }
  }

  function renderStress() {
    const sb = $('scenBody');
    clear(sb);
    for (const s of analysis.scenarios) {
      const tr = el('tr');
      tr.append(td(s.label), td(money(s.pnlUsd), 'num'), td(pct(s.pnlPct, true), 'num'));
      sb.append(tr);
    }
    const plan = analysis.rebalance;
    const pb = $('planBody');
    clear(pb);
    if (!plan.actions.length) {
      const tr = el('tr');
      const c = td(analysis.empty ? 'Nothing to rebalance.' : 'All rules pass. No trades needed.');
      c.colSpan = 8;
      tr.append(c);
      pb.append(tr);
    }
    for (const a of plan.actions) {
      const tr = el('tr');
      const act = td();
      act.append(badge(a.action, a.action === 'Exit' ? 'risk' : 'warn'));
      tr.append(td(a.symbol, 'sym'), act, td(money(a.sellUsd), 'num'), td(a.sellUnits === null ? 'n/a' : num.format(a.sellUnits), 'num'));
      tr.append(td(pct(a.targetWeightPct), 'num'), td(a.slices === null ? 'n/a' : String(a.slices), 'num'), td(a.estHaircutPct === null ? 'n/a' : pct(a.estHaircutPct), 'num'));
      tr.append(td(a.reasons.map((r) => REASON_TEXT[r] || r).join(', ')));
      pb.append(tr);
    }
    $('planSummary').textContent = plan.actions.length ? `Move ${usd0.format(plan.stableAddUsd)} to stablecoins across ${plan.actions.length} trades.` : '';
    renderRules($('afterBody'), plan.after, false);
  }

  function renderAll() {
    renderMeta();
    $('emptyState').hidden = !analysis.empty;
    if (analysis.empty) {
      const unpriced = analysis.unpricedCount;
      $('emptyText').textContent = unpriced
        ? `This wallet is valid. It holds ${unpriced} token account(s), but none has a CoinGecko USD price, so there is no value to analyse.`
        : 'This wallet is valid but holds no SOL and no SPL tokens with a balance.';
    }
    renderKpis();
    renderRules($('rulesBody'), analysis.rules, true);
    renderSol();
    renderTiers();
    renderPositions();
    renderStress();
    $('results').hidden = false;
  }

  /* Loading */
  async function loadPortfolio(query, label) {
    setStatus($('status'), `Loading ${label}...`);
    $('analyzeBtn').disabled = true;
    try {
      current = await getJson(`/api/portfolio?${query}`);
      recompute();
      if (analysis.totalValueUsd > 0) $('szPort').value = Math.round(analysis.totalValueUsd);
      renderSizing();
      const msg = current.source === 'sample' ? 'Sample wallet loaded. Figures are illustrative.'
        : analysis.empty ? 'Wallet is valid. No priced holdings found.' : 'Analysis complete.';
      setStatus($('status'), msg, 'ok');
    } catch (e) {
      setStatus($('status'), e.message, 'error');
    } finally {
      $('analyzeBtn').disabled = false;
    }
  }

  $('walletForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const a = $('address').value.trim();
    if (!isAddress(a)) return setStatus($('status'), 'Enter a valid Solana wallet address (base58, 32 to 44 characters).', 'error');
    if (!serverHasKey) return setStatus($('status'), 'The server has no CoinGecko API key, so live analysis is off. Load a sample wallet instead.', 'error');
    return loadPortfolio(`address=${encodeURIComponent(a)}`, 'wallet');
  });
  for (const b of document.querySelectorAll('[data-sample]')) {
    b.addEventListener('click', () => loadPortfolio(`sample=${encodeURIComponent(b.dataset.sample)}`, b.textContent));
  }

  $('openInspector').addEventListener('click', () => {
    $('results').hidden = false;
    if (!current) {
      $('resTitle').textContent = 'Pre-Trade Inspector';
      clear($('resMeta'));
      $('resNote').hidden = true;
    }
    selectTab(tabById('inspector'));
    $('mint').focus();
  });

  /* Inspector */
  function kvRows(dl, rows) {
    clear(dl);
    for (const [k, v, cls] of rows) {
      dl.append(el('dt', k));
      const dd = el('dd');
      if (v instanceof Node) dd.append(v); else dd.textContent = v;
      if (cls) dd.className = cls;
      dl.append(dd);
    }
  }
  function authority(status, addr, kind) {
    const span = el('span');
    span.append(badge(status, kind));
    if (addr) span.append(el('span', addr, 'sub mono'));
    return span;
  }

  function renderToken(t) {
    lastToken = t;
    $('inspectOut').hidden = false;
    const vb = $('vBadge');
    vb.textContent = t.verdict;
    vb.className = `badge verdict ${STATUS_CLASS[t.verdict]}`;
    $('vSub').textContent = `${t.symbol} ${t.source === 'sample' ? '(sample data)' : ''}`.trim();
    kvRows($('vMarket'), [
      ['Price', price(t.priceUsd), 'num'],
      ['24h change', pct(t.change24h, true), 'num'],
      ['Pool reserve', t.reserveUsd === null ? 'n/a' : usd0.format(t.reserveUsd), 'num'],
      ['24h volume', t.volume24hUsd === null ? 'n/a' : usd0.format(t.volume24hUsd), 'num'],
      ['Turnover (vol / reserve)', t.turnover === null ? 'n/a' : `${t.turnover.toFixed(2)}x`, 'num'],
      ['Max size (2% of reserve)', t.maxPositionUsd === null ? 'n/a' : usd0.format(t.maxPositionUsd), 'num'],
      ['Source', el('a', ATTRIBUTION_TEXT)],
    ]);
    const src = $('vMarket').querySelector('a');
    src.href = ATTRIBUTION_URL; src.target = '_blank'; src.rel = 'noopener';

    const o = t.onchain;
    if (o) {
      const ex = o.extensions;
      const tf = ex.transferFee;
      kvRows($('vChain'), [
        ['Owner program', `${o.program}`],
        ['Mint authority', authority(o.mintAuthorityStatus, o.mintAuthority, o.mintAuthority ? 'warn' : 'pass')],
        ['Freeze authority', authority(o.freezeAuthorityStatus, o.freezeAuthority, o.freezeAuthority ? 'warn' : 'pass')],
        ['Decimals', o.decimals === null ? 'n/a' : String(o.decimals), 'num'],
        ['Supply', o.supply === null ? 'n/a' : num2.format(o.supply), 'num'],
        ['Transfer fee', tf ? `${tf.feePct}%${tf.uncapped ? ', no practical maximum' : `, max ${num.format(tf.maximumFeeTokens)} tokens`}${tf.olderFeeBps !== tf.newerFeeBps ? ` (changing from ${tf.olderFeeBps / 100}% at epoch ${tf.newerEpoch})` : ''}` : 'None'],
        ['Permanent delegate', ex.permanentDelegate ? authority('Active', ex.permanentDelegate, 'risk') : 'None'],
        ['Transfer hook', ex.transferHook ? authority('Active', ex.transferHook.programId, 'warn') : 'None'],
        ['Extensions', ex.names.length ? ex.names.join(', ') : 'None'],
      ]);
    } else {
      kvRows($('vChain'), [['Status', 'Not available. See findings.']]);
    }

    const sz = $('vSizes');
    clear(sz);
    for (const s of t.exampleSizes) {
      const tr = el('tr');
      tr.append(td(usd0.format(s.sizeUsd), 'num'), td(pct(s.haircutPct), 'num'), td(money(s.realizableUsd), 'num'), td(String(s.slices), 'num'));
      sz.append(tr);
    }
    $('vSizesNote').textContent = t.exampleSizes.length
      ? 'Constant-product model on reserve / 2, before any transfer fee. Estimates only.'
      : 'No pool reserve data, so exit cost cannot be estimated.';

    const fl = $('vFindings');
    clear(fl);
    const order = { 'HIGH RISK': 0, CAUTION: 1, PASS: 2 };
    for (const f of [...t.findings].sort((a, b) => order[a.level] - order[b.level])) {
      const li = el('li');
      li.append(badge(f.level, STATUS_CLASS[f.level]), el('span', f.text));
      fl.append(li);
    }
    renderSizing();
  }

  function renderSizing() {
    const out = $('szOut');
    if (!lastToken) return;
    try {
      const r = RiskLens.sizePosition({
        portfolioUsd: Number($('szPort').value), riskPct: Number($('szRisk').value), stopPct: Number($('szStop').value), reserveUsd: lastToken.reserveUsd,
      });
      kvRows(out, [
        ['Position size', usd.format(r.sizeUsd), 'num'],
        ['Max loss at stop', usd.format(r.maxLossUsd), 'num'],
        ['Capped by liquidity', r.cappedByLiquidity ? `Yes (uncapped ${usd0.format(r.uncappedUsd)})` : 'No'],
        ['Entry impact (est.)', r.estEntryImpactPct === null ? 'n/a' : pct(r.estEntryImpactPct), 'num'],
        ['TWAP slices', r.slices === null ? 'n/a' : String(r.slices), 'num'],
      ]);
    } catch (e) {
      kvRows(out, [['Input', 'Enter positive numbers for portfolio, risk and stop.']]);
    }
  }
  for (const id of ['szPort', 'szRisk', 'szStop']) $(id).addEventListener('input', renderSizing);

  async function runCheck(mint) {
    setStatus($('mintStatus'), 'Checking mint...');
    $('checkBtn').disabled = true;
    const useSample = !serverHasKey || (current && current.source === 'sample');
    try {
      const t = await getJson(`/api/token-check?mint=${encodeURIComponent(mint)}${useSample ? '&sample=1' : ''}`);
      renderToken(t);
      setStatus($('mintStatus'), t.source === 'sample' ? 'Sample data. Figures are illustrative.' : 'Check complete.', 'ok');
    } catch (e) {
      setStatus($('mintStatus'), e.message, 'error');
    } finally {
      $('checkBtn').disabled = false;
    }
  }
  $('mintForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const m = $('mint').value.trim();
    if (!isAddress(m)) return setStatus($('mintStatus'), 'Enter a valid Solana token mint address.', 'error');
    return runCheck(m);
  });

  /* Exports */
  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }
  function csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    // Quote, and neutralise leading formula characters for spreadsheet safety.
    const safe = /^[=+\-@]/.test(s) && Number.isNaN(Number(s)) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  }
  function stamp() { return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'); }
  $('exportCsv').addEventListener('click', () => {
    if (!analysis) return;
    const head = ['symbol', 'mint', 'tier', 'amount', 'price_usd', 'paper_value_usd', 'weight_pct', 'change_24h_pct', 'pool_reserve_usd', 'volume_24h_usd', 'est_haircut_pct', 'est_realizable_usd', 'twap_slices', 'flags'];
    const lines = [`# ${ATTRIBUTION_TEXT} (${ATTRIBUTION_URL})`, `# Solana Risk Lens export, ${current.source} data, as of ${current.asOf}. Haircut and realizable values are model estimates.`, head.join(',')];
    for (const p of analysis.positions) {
      lines.push([p.symbol, p.mint, p.tierLabel, p.amount, p.priceUsd, p.valueUsd, p.weightPct, p.change24h, p.reserveUsd, p.volume24hUsd,
        p.exit.modelled ? p.exit.haircutPct : '', p.exit.modelled ? p.exit.realizableUsd : '', p.exit.modelled ? p.exit.slices : '', p.flags.join(' ')].map(csvCell).join(','));
    }
    download(`solana-risk-lens-${stamp()}.csv`, `${lines.join('\n')}\n`, 'text/csv');
  });
  $('exportJson').addEventListener('click', () => {
    if (!analysis) return;
    const out = {
      attribution: { text: ATTRIBUTION_TEXT, url: ATTRIBUTION_URL },
      generator: 'Solana Risk Lens',
      source: current.source, dataMode: current.dataMode, asOf: current.asOf, profile: current.profile || null,
      note: 'Exit haircut, TWAP slices, SOL-beta and the rebalance plan are model estimates. See README for assumptions.',
      analysis,
    };
    download(`solana-risk-lens-${stamp()}.json`, JSON.stringify(out, null, 2), 'application/json');
  });

  /* Boot */
  (async function boot() {
    try {
      const h = await getJson('/api/health');
      serverHasKey = Boolean(h.coingeckoKey);
      if (!serverHasKey) setStatus($('status'), 'No CoinGecko API key on the server: live analysis is off. The sample wallets work without a key.');
    } catch (e) {
      setStatus($('status'), 'Server not reachable.', 'error');
    }
    try {
      const s = await getJson('/api/samples');
      const row = $('sampleMints');
      for (const m of s.mints.filter((x) => x.onchain)) {
        const b = el('button', m.symbol, 'sm');
        b.type = 'button';
        b.addEventListener('click', () => { $('mint').value = m.mint; runCheck(m.mint); });
        row.append(b);
      }
      row.append(el('span', 'Fictional sample tokens with on-chain mint records.', 'small muted'));
    } catch (e) { /* sample list is optional */ }
  }());
}());
