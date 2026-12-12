'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/sources');
const { mockUpstream, OWNER, USDC, THIN, T22, NFT, SPL_TOKEN, TOKEN_2022 } = require('../fixtures/mock-upstream');

const ENV = { COINGECKO_API_KEY: 'test-key', SOLANA_RPC_URL: 'https://rpc.example.test' };
const cg = S.coingeckoConfig(ENV);

test('readWallet queries both token programs with the canonical program IDs and skips NFTs', async () => {
  const { calls, fetchImpl } = mockUpstream();
  const w = await S.readWallet(fetchImpl, ENV.SOLANA_RPC_URL, OWNER);
  const pids = calls.map((c) => JSON.parse(c.init.body)).filter((b) => b.method === 'getTokenAccountsByOwner').map((b) => b.params[1].programId).sort();
  assert.deepEqual(pids, [SPL_TOKEN, TOKEN_2022].sort());
  assert.equal(w.sol, 2.5);
  assert.deepEqual(w.tokens.map((t) => t.mint).sort(), [USDC, THIN, T22].sort());
  assert.ok(!w.tokens.some((t) => t.mint === NFT));
});

test('loadPortfolio uses onchain prices with reserve and 24h volume', async () => {
  const { calls, fetchImpl } = mockUpstream();
  const p = await S.loadPortfolio(fetchImpl, ENV, OWNER);
  assert.equal(p.dataMode, 'onchain');
  assert.equal(p.note, null);
  const thin = p.positions.find((x) => x.mint === THIN);
  assert.equal(thin.symbol, 'THIN');
  assert.equal(thin.reserveUsd, 42000);
  assert.equal(thin.volume24hUsd, 9000);
  const sol = p.positions.find((x) => x.isNative);
  assert.equal(sol.priceUsd, 150);
  assert.equal(p.solChange24h, -1.5);
  const priceUrl = calls.find((c) => c.url.includes('/onchain/simple/')).url;
  for (const q of ['include_24hr_vol=true', 'include_24hr_price_change=true', 'include_total_reserve_in_usd=true']) assert.ok(priceUrl.includes(q), q);
  const hdr = calls.find((c) => c.url.includes('/onchain/simple/')).init.headers;
  assert.equal(hdr['x-cg-demo-api-key'], 'test-key');
});

for (const status of [401, 403, 404]) {
  test(`priceTokens falls back to /simple/token_price on ${status}`, async () => {
    const { calls, fetchImpl } = mockUpstream({ onchainStatus: status });
    const r = await S.priceTokens(fetchImpl, cg, [USDC, THIN]);
    assert.equal(r.dataMode, 'fallback');
    assert.equal(r.prices[USDC].priceUsd, 0.9998); // matched case-insensitively
    assert.equal(r.prices[USDC].volume24hUsd, 250000000);
    assert.equal(r.prices[THIN].reserveUsd, null);
    const fb = calls.find((c) => c.url.includes('/simple/token_price/solana')).url;
    assert.ok(fb.includes('include_24hr_vol=true') && fb.includes('include_24hr_change=true'));
  });
}

test('priceTokens does not hide rate limits (429) behind the fallback', async () => {
  const { fetchImpl } = mockUpstream({ onchainStatus: 429 });
  await assert.rejects(S.priceTokens(fetchImpl, cg, [USDC]), (e) => e.status === 429);
});

test('coingeckoConfig selects demo or pro base URL and header', () => {
  assert.deepEqual(S.coingeckoConfig({ COINGECKO_API_KEY: 'k' }), { base: 'https://api.coingecko.com/api/v3', header: 'x-cg-demo-api-key', key: 'k' });
  assert.deepEqual(S.coingeckoConfig({ COINGECKO_API_KEY: 'k', COINGECKO_PLAN: 'pro' }), { base: 'https://pro-api.coingecko.com/api/v3', header: 'x-cg-pro-api-key', key: 'k' });
});

test('solMarketChart requests 7 daily points and returns null when rate limited', async () => {
  const ok = mockUpstream();
  const prices = await S.solMarketChart(ok.fetchImpl, cg);
  assert.equal(prices.length, 8);
  const url = ok.calls[0].url;
  assert.ok(url.includes('/coins/solana/market_chart?vs_currency=usd&days=7&interval=daily'));
  const limited = mockUpstream({ chartStatus: 429 });
  assert.equal(await S.solMarketChart(limited.fetchImpl, cg), null);
});

test('readMint parses the account through getAccountInfo jsonParsed', async () => {
  const { calls, fetchImpl } = mockUpstream();
  const o = await S.readMint(fetchImpl, ENV.SOLANA_RPC_URL, T22);
  assert.equal(o.program, 'Token-2022');
  assert.equal(o.extensions.transferFee.feeBps, 300);
  assert.equal(o.extensions.transferFee.maximumFeeTokens, 1000);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.method, 'getAccountInfo');
  assert.equal(body.params[1].encoding, 'jsonParsed');
});

test('checkToken combines market data and on-chain data into a verdict', async () => {
  const { fetchImpl } = mockUpstream();
  const r = await S.checkToken(fetchImpl, ENV, T22);
  assert.equal(r.symbol, 'TAX');
  assert.equal(r.verdict, 'CAUTION'); // 3% fee plus active mint authority
  assert.equal(r.onchain.program, 'Token-2022');
  assert.equal(r.turnover, 0.32);
  assert.equal(r.dataMode, 'onchain');
});

test('checkToken: RPC failure keeps the market data and flags on-chain data as unverified', async () => {
  const { fetchImpl } = mockUpstream({ rpcFail: true });
  const r = await S.checkToken(fetchImpl, ENV, USDC);
  assert.equal(r.onchain, null);
  assert.ok(r.findings.some((f) => f.code === 'onchain_unavailable'));
  assert.equal(r.priceUsd, 1.0001);
});

test('checkToken: a mint with no CoinGecko price is HIGH RISK, not an error', async () => {
  const { fetchImpl } = mockUpstream();
  const unknown = 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So';
  const r = await S.checkToken(fetchImpl, ENV, unknown);
  assert.equal(r.priceUsd, null);
  assert.equal(r.verdict, 'HIGH RISK');
});

test('checkToken: a wallet address (not a mint) raises 422', async () => {
  const { fetchImpl } = mockUpstream({ accountInfo: { owner: '11111111111111111111111111111111', data: ['', 'base64'], lamports: 1 } });
  await assert.rejects(S.checkToken(fetchImpl, ENV, OWNER), (e) => e.status === 422);
  const none = mockUpstream({ accountInfo: null });
  await assert.rejects(S.checkToken(none.fetchImpl, ENV, OWNER), (e) => e.status === 422);
});

test('checkToken in fallback mode uses the contract endpoint for the symbol', async () => {
  const { fetchImpl } = mockUpstream({ onchainStatus: 403 });
  const r = await S.checkToken(fetchImpl, ENV, THIN);
  assert.equal(r.symbol, 'THIN');
  assert.equal(r.dataMode, 'fallback');
  assert.equal(r.note, S.FALLBACK_NOTE);
  assert.ok(r.findings.some((f) => f.code === 'reserve_unknown'));
});
