'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { mockUpstream, OWNER, T22, USDC } = require('../fixtures/mock-upstream');

const ATTR = { text: 'Data provided by CoinGecko', url: 'https://www.coingecko.com' };
const KEYED = { COINGECKO_API_KEY: 'test-key', SOLANA_RPC_URL: 'https://rpc.example.test' };

async function withServer(opts, fn) {
  const server = createServer(opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, server);
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const get = async (url) => { const r = await fetch(url); return { status: r.status, body: await r.json() }; };

test('serves the UI, the shared risk module, health and sample list', async () => {
  await withServer({ env: {} }, async (base) => {
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /Solana Risk Lens/);
    const shared = await fetch(`${base}/shared/risk.js`);
    assert.equal(shared.status, 200);
    assert.match(shared.headers.get('content-type'), /javascript/);
    assert.match(await shared.text(), /root\.RiskLens = factory\(\)/);
    const h = (await get(`${base}/api/health`)).body;
    assert.equal(h.version, '2.0.0');
    assert.equal(h.coingeckoKey, false);
    const s = (await get(`${base}/api/samples`)).body;
    assert.deepEqual(s.profiles.map((p) => p.id), ['balanced', 'degen', 'dao']);
    assert.ok(s.mints.some((m) => m.symbol === 'RUGTAX' && m.onchain));
    assert.equal((await fetch(`${base}/..%2fserver.js`)).status, 404);
    assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
    assert.equal((await fetch(`${base}/api/health`, { method: 'POST' })).status, 405);
  });
});

test('all three sample wallets work without an API key', async () => {
  await withServer({ env: {} }, async (base) => {
    for (const id of ['balanced', 'degen', 'dao']) {
      const { status, body } = await get(`${base}/api/portfolio?sample=${id}`);
      assert.equal(status, 200);
      assert.equal(body.source, 'sample');
      assert.equal(body.profile, id);
      assert.deepEqual(body.attribution, ATTR);
      assert.ok(body.totalValueUsd > 0);
      assert.ok(Array.isArray(body.rawPositions) && body.rawPositions.length === body.positionCount);
      assert.equal(body.solBeta.market.source, 'sample');
      assert.equal(body.rules.length, 4);
      assert.ok(body.rebalance.after.every((r) => r.status === 'PASS'));
    }
    assert.equal((await get(`${base}/api/portfolio?sample=1`)).body.profile, 'balanced');
    assert.equal((await get(`${base}/api/portfolio?sample=nope`)).status, 400);
  });
});

test('policy limits can be passed as query parameters', async () => {
  await withServer({ env: {} }, async (base) => {
    const strict = (await get(`${base}/api/portfolio?sample=dao&maxSingleWeightPct=20`)).body;
    assert.equal(strict.policy.maxSingleWeightPct, 20);
    assert.equal(strict.rules.find((r) => r.id === 'maxSingleWeightPct').status, 'BREACH');
    const junk = (await get(`${base}/api/portfolio?sample=dao&maxSingleWeightPct=abc`)).body;
    assert.equal(junk.policy.maxSingleWeightPct, 35);
  });
});

test('wallet validation and missing key', async () => {
  await withServer({ env: {} }, async (base) => {
    assert.equal((await get(`${base}/api/portfolio?address=bad`)).status, 400);
    assert.equal((await get(`${base}/api/portfolio?address=TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9AH9i8ZaRjDBR`)).status, 400);
    const r = await get(`${base}/api/portfolio?address=${OWNER}`);
    assert.equal(r.status, 503);
    assert.match(r.body.error, /COINGECKO_API_KEY/);
  });
});

test('live wallet analysis with SOL market chart, caches the wallet read', async () => {
  const { calls, fetchImpl } = mockUpstream();
  await withServer({ env: KEYED, fetchImpl }, async (base) => {
    const { status, body } = await get(`${base}/api/portfolio?address=${OWNER}`);
    assert.equal(status, 200);
    assert.equal(body.source, 'live');
    assert.equal(body.dataMode, 'onchain');
    assert.equal(body.rpcHost, 'rpc.example.test');
    assert.equal(body.solBeta.market.source, 'market_chart');
    assert.equal(body.positionCount, 4);
    assert.ok(body.exit.realizableUsd <= body.exit.paperValueUsd);
    const n = calls.length;
    const again = await get(`${base}/api/portfolio?address=${OWNER}&minStablePct=50`);
    assert.equal(calls.length, n, 'served from cache');
    assert.equal(again.body.policy.minStablePct, 50);
  });
});

test('SOL chart rate limit falls back to the 24h change', async () => {
  const { fetchImpl } = mockUpstream({ chartStatus: 429 });
  await withServer({ env: KEYED, fetchImpl }, async (base) => {
    const { body } = await get(`${base}/api/portfolio?address=${OWNER}`);
    assert.equal(body.solBeta.market.source, '24h_fallback');
    assert.equal(body.solBeta.market.change24hPct, -1.5);
  });
});

test('a valid empty wallet returns an informational empty state', async () => {
  const { fetchImpl } = mockUpstream({ emptyWallet: true });
  await withServer({ env: KEYED, fetchImpl }, async (base) => {
    const { status, body } = await get(`${base}/api/portfolio?address=${OWNER}`);
    assert.equal(status, 200);
    assert.equal(body.empty, true);
    assert.equal(body.totalValueUsd, 0);
    assert.match(body.note, /no SOL and no SPL tokens/);
  });
});

test('fallback mode is reported on the portfolio', async () => {
  const { fetchImpl } = mockUpstream({ onchainStatus: 401 });
  await withServer({ env: KEYED, fetchImpl }, async (base) => {
    const { body } = await get(`${base}/api/portfolio?address=${OWNER}`);
    assert.equal(body.dataMode, 'fallback');
    assert.match(body.note, /Fallback mode/);
  });
});

test('token check: sample Token-2022 mint, real mint in sample mode, unknown sample mint', async () => {
  await withServer({ env: {} }, async (base) => {
    const rug = (await get(`${base}/api/token-check?sample=1&mint=2K3U1ejcViCsNmsbnNYmskPxqJoPXx2Cf8KLpRJEe37Z`)).body;
    assert.equal(rug.verdict, 'HIGH RISK');
    assert.equal(rug.onchain.program, 'Token-2022');
    assert.deepEqual(rug.attribution, ATTR);
    const usdc = (await get(`${base}/api/token-check?sample=1&mint=${USDC}`)).body;
    assert.equal(usdc.onchain, null);
    assert.match(usdc.findings.find((f) => f.code === 'onchain_unavailable').text, /Sample mode/);
    assert.equal((await get(`${base}/api/token-check?sample=1&mint=${OWNER}`)).status, 404);
    assert.equal((await get(`${base}/api/token-check?mint=bad`)).status, 400);
    assert.equal((await get(`${base}/api/token-check?mint=${T22}`)).status, 503);
  });
});

test('token check live: verdict, 422 for non-mint, 429 passthrough', async () => {
  const live = mockUpstream();
  await withServer({ env: KEYED, fetchImpl: live.fetchImpl }, async (base) => {
    const { status, body } = await get(`${base}/api/token-check?mint=${T22}`);
    assert.equal(status, 200);
    assert.equal(body.source, 'live');
    assert.equal(body.verdict, 'CAUTION');
    assert.deepEqual(body.attribution, ATTR);
  });
  const notMint = mockUpstream({ accountInfo: { owner: '11111111111111111111111111111111', data: ['', 'base64'], lamports: 1 } });
  await withServer({ env: KEYED, fetchImpl: notMint.fetchImpl }, async (base) => {
    const r = await get(`${base}/api/token-check?mint=${OWNER}`);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /not an SPL token mint/);
  });
  const limited = mockUpstream({ onchainStatus: 429 });
  await withServer({ env: KEYED, fetchImpl: limited.fetchImpl }, async (base) => {
    assert.equal((await get(`${base}/api/token-check?mint=${T22}`)).status, 429);
  });
});
