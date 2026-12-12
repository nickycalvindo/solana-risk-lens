'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { analyze, solMarketStats, normalizePolicy } = require('./lib/risk');
const { isSolanaAddress, loadPortfolio, checkToken, solMarketChart, coingeckoConfig, FALLBACK_NOTE } = require('./lib/sources');
const { parseMintAccount, inspect } = require('./lib/inspector');
const { createCache } = require('./lib/cache');

// Minimal .env loader so the project runs with zero npm dependencies.
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv(path.join(__dirname, '.env'));

const VERSION = require('./package.json').version;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED = { '/shared/risk.js': path.join(__dirname, 'lib', 'risk.js') };
const SAMPLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'samples.json'), 'utf8'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const ATTRIBUTION = { text: 'Data provided by CoinGecko', url: 'https://www.coingecko.com' };
const CACHE_MS = 60000;
const SOL_CHART_MS = 10 * 60000;
const CACHE_MAX = 200;
const NO_KEY = 'COINGECKO_API_KEY is not set on the server. Copy .env.example to .env and add your CoinGecko key, or use the sample wallets.';
const EMPTY_NOTE = 'This wallet holds no SOL and no SPL tokens with a CoinGecko USD price. Nothing to analyse yet. Token accounts without a price are listed below when present.';

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function upstreamError(res, e) {
  if (e.status === 422) return send(res, 422, { error: e.message });
  const status = e.status === 429 ? 429 : 502;
  return send(res, status, {
    error: status === 429 ? 'Rate limited by an upstream API. Wait a minute and try again.' : `Could not load data from CoinGecko or Solana RPC: ${e.message}`,
  });
}

/** Policy overrides from the query string, for example ?maxSingleWeightPct=30. Unknown keys are ignored. */
function policyFrom(url) {
  const out = {};
  for (const k of ['maxSingleWeightPct', 'minStablePct', 'minPoolReserveUsd', 'maxHaircutPct']) {
    const v = url.searchParams.get(k);
    if (v !== null && v !== '') out[k] = Number(v);
  }
  return normalizePolicy(out);
}

function sampleProfileId(raw) {
  if (raw === '1') return 'balanced';
  return Object.prototype.hasOwnProperty.call(SAMPLES.profiles, raw) ? raw : null;
}

/**
 * Builds the HTTP server. fetchImpl and env are injectable so tests run offline.
 */
function createServer({ fetchImpl = fetch, env = process.env } = {}) {
  const portfolioCache = createCache({ ttlMs: CACHE_MS, max: CACHE_MAX });
  const tokenCache = createCache({ ttlMs: CACHE_MS, max: CACHE_MAX });
  const solCache = createCache({ ttlMs: SOL_CHART_MS, max: 2 });

  async function solMarket(change24h) {
    let prices = solCache.get('chart');
    if (prices === undefined) {
      prices = await solMarketChart(fetchImpl, coingeckoConfig(env));
      // Cache failures too, so a rate-limited API is not hit again on every request.
      solCache.set('chart', prices);
    }
    return solMarketStats(prices, change24h);
  }

  function respondPortfolio(res, base, positions, policy, market) {
    const analysis = analyze(positions, { policy, solMarket: market });
    return send(res, 200, {
      ...base,
      attribution: ATTRIBUTION,
      note: analysis.empty ? [base.note, EMPTY_NOTE].filter(Boolean).join(' ') : base.note,
      rawPositions: positions,
      ...analysis,
    });
  }

  async function portfolio(url, res) {
    const policy = policyFrom(url);
    const sampleRaw = url.searchParams.get('sample');
    if (sampleRaw !== null) {
      const id = sampleProfileId(sampleRaw);
      if (!id) return send(res, 400, { error: `Unknown sample profile. Use one of: ${Object.keys(SAMPLES.profiles).join(', ')}.` });
      const prof = SAMPLES.profiles[id];
      const market = { ...solMarketStats(SAMPLES.solMarketChart.prices, -3.2), source: 'sample' };
      return respondPortfolio(res, {
        source: 'sample', dataMode: 'sample', profile: id, profileLabel: prof.label, profileDescription: prof.description,
        note: SAMPLES.note, asOf: new Date().toISOString(), rpcHost: null, truncated: false,
      }, prof.positions, policy, market);
    }
    const address = (url.searchParams.get('address') || '').trim();
    if (!isSolanaAddress(address)) return send(res, 400, { error: 'Enter a valid Solana wallet address (base58 public key that decodes to 32 bytes).' });
    if (!env.COINGECKO_API_KEY) return send(res, 503, { error: NO_KEY });

    try {
      let raw = portfolioCache.get(address);
      if (!raw) {
        raw = await loadPortfolio(fetchImpl, env, address);
        raw.asOf = new Date().toISOString();
        portfolioCache.set(address, raw);
      }
      const market = await solMarket(raw.solChange24h);
      return respondPortfolio(res, {
        source: 'live', dataMode: raw.dataMode, note: raw.note, asOf: raw.asOf, rpcHost: raw.rpcHost, truncated: raw.truncated,
      }, raw.positions, policy, market);
    } catch (e) {
      return upstreamError(res, e);
    }
  }

  async function tokenCheck(url, res) {
    const mint = (url.searchParams.get('mint') || '').trim();
    if (!isSolanaAddress(mint)) return send(res, 400, { error: 'Enter a valid Solana token mint address (base58 public key that decodes to 32 bytes).' });

    if (url.searchParams.get('sample') !== null) {
      const t = SAMPLES.tokens[mint];
      if (!t) return send(res, 404, { error: 'This mint is not in the sample data. Sample mode only knows the tokens used by the sample wallets.' });
      const onchain = t.account ? parseMintAccount(t.account, mint) : null;
      const body = inspect({
        mint, symbol: t.symbol, market: t, onchain, dataMode: 'sample',
        onchainNote: onchain ? null : 'Sample mode has no on-chain record for this real mint. Run with a CoinGecko key to read its authorities and extensions live.',
      });
      return send(res, 200, { source: 'sample', asOf: new Date().toISOString(), attribution: ATTRIBUTION, note: SAMPLES.note, ...body });
    }
    if (!env.COINGECKO_API_KEY) return send(res, 503, { error: NO_KEY });

    const hit = tokenCache.get(mint);
    if (hit) return send(res, 200, hit);
    try {
      const t = await checkToken(fetchImpl, env, mint);
      const body = { source: 'live', asOf: new Date().toISOString(), attribution: ATTRIBUTION, ...t };
      tokenCache.set(mint, body);
      return send(res, 200, body);
    } catch (e) {
      return upstreamError(res, e);
    }
  }

  function serveFile(file, res) {
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'Not found' });
      send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
    });
  }

  function serveStatic(url, res) {
    if (SHARED[url.pathname]) return serveFile(SHARED[url.pathname], res);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
    return serveFile(file, res);
  }

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, version: VERSION, coingeckoKey: Boolean(env.COINGECKO_API_KEY), samples: Object.keys(SAMPLES.profiles) });
    if (url.pathname === '/api/samples') {
      return send(res, 200, {
        profiles: Object.entries(SAMPLES.profiles).map(([id, p]) => ({ id, label: p.label, description: p.description })),
        mints: Object.values(SAMPLES.tokens).map((t) => ({ mint: t.mint, symbol: t.symbol, onchain: Boolean(t.account) })),
      });
    }
    if (url.pathname === '/api/portfolio') return portfolio(url, res);
    if (url.pathname === '/api/token-check') return tokenCheck(url, res);
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    return serveStatic(url, res);
  });
  server.caches = { portfolioCache, tokenCache, solCache };
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, () => console.log(`Solana Risk Lens ${VERSION} running at http://localhost:${port}`));
}

let defaultServer;
function handler(req, res) {
  if (!defaultServer) defaultServer = createServer();
  return new Promise((resolve) => {
    res.once('finish', resolve);
    res.once('close', resolve);
    defaultServer.emit('request', req, res);
  });
}
handler.createServer = createServer;
handler.ATTRIBUTION = ATTRIBUTION;
handler.FALLBACK_NOTE = FALLBACK_NOTE;
module.exports = handler;
