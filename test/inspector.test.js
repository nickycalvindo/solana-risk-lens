'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMintAccount, buildVerdict, inspect, NotAMintError, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } = require('../lib/inspector');
const samples = require('../fixtures/samples.json');

const bySymbol = (s) => Object.values(samples.tokens).find((t) => t.symbol === s);
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const AUTH = 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg';

// getAccountInfo value in jsonParsed shape (see solana-account-decoder).
function mintValue({ program = 'spl-token', owner = TOKEN_PROGRAM, mintAuthority = null, freezeAuthority = null, decimals = 6, extensions } = {}) {
  const info = { decimals, mintAuthority, freezeAuthority, isInitialized: true, supply: '5000000000' };
  if (extensions) info.extensions = extensions;
  return { owner, lamports: 1461600, executable: false, data: { program, parsed: { type: 'mint', info }, space: 82 } };
}

test('parses an SPL Token mint with renounced authorities', () => {
  const t = bySymbol('DEEPX');
  const o = parseMintAccount(t.account, t.mint);
  assert.equal(o.program, 'SPL Token');
  assert.equal(o.programId, TOKEN_PROGRAM);
  assert.equal(o.mintAuthorityStatus, 'Renounced');
  assert.equal(o.freezeAuthorityStatus, 'Disabled');
  assert.deepEqual(o.extensions.names, []);
  const r = inspect({ mint: t.mint, symbol: 'DEEPX', market: t, onchain: o, dataMode: 'sample' });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.exampleSizes.length, 3);
});

test('parses Token-2022 transfer fee, permanent delegate and authorities', () => {
  const t = bySymbol('RUGTAX');
  const o = parseMintAccount(t.account, t.mint);
  assert.equal(o.program, 'Token-2022');
  assert.equal(o.programId, TOKEN_2022_PROGRAM);
  assert.equal(o.mintAuthorityStatus, 'Active');
  assert.equal(o.freezeAuthorityStatus, 'Active');
  assert.equal(o.extensions.transferFee.feeBps, 800);
  assert.equal(o.extensions.transferFee.feePct, 8);
  assert.equal(o.extensions.transferFee.uncapped, true);
  assert.ok(o.extensions.permanentDelegate);
  assert.ok(o.extensions.names.includes('metadataPointer'));
  const r = inspect({ mint: t.mint, symbol: 'RUGTAX', market: t, onchain: o, dataMode: 'sample' });
  assert.equal(r.verdict, 'HIGH RISK');
  const codes = r.findings.map((f) => f.code);
  for (const c of ['transfer_fee', 'permanent_delegate', 'mint_authority', 'freeze_authority', 'reserve_thin', 'turnover_high']) assert.ok(codes.includes(c), c);
});

test('transfer fee: capped maximum converts to tokens and uses the higher of older and newer fee', () => {
  const o = parseMintAccount(mintValue({
    program: 'spl-token-2022', owner: TOKEN_2022_PROGRAM, decimals: 6,
    extensions: [{ extension: 'transferFeeConfig', state: {
      transferFeeConfigAuthority: AUTH, withdrawWithheldAuthority: AUTH, withheldAmount: 0,
      olderTransferFee: { epoch: 500, maximumFee: 1000000, transferFeeBasisPoints: 100 },
      newerTransferFee: { epoch: 502, maximumFee: 5000000, transferFeeBasisPoints: 250 },
    } }],
  }), 'x');
  const tf = o.extensions.transferFee;
  assert.equal(tf.feeBps, 250);
  assert.equal(tf.olderFeeBps, 100);
  assert.equal(tf.newerEpoch, 502);
  assert.equal(tf.uncapped, false);
  assert.equal(tf.maximumFeeTokens, 5);
  const v = buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6 }, o);
  assert.equal(v.verdict, 'CAUTION'); // 2.5% fee is below the 5% high-risk line
});

test('other Token-2022 extensions are detected; an unset transfer hook is ignored', () => {
  const o = parseMintAccount(mintValue({
    program: 'spl-token-2022', owner: TOKEN_2022_PROGRAM,
    extensions: [
      { extension: 'transferHook', state: { authority: AUTH, programId: null } },
      { extension: 'defaultAccountState', state: { accountState: 'frozen' } },
      { extension: 'mintCloseAuthority', state: { closeAuthority: AUTH } },
      { extension: 'someFutureExtension', state: {} },
    ],
  }), 'x');
  assert.equal(o.extensions.transferHook, null);
  assert.equal(o.extensions.defaultFrozen, true);
  assert.equal(o.extensions.mintCloseAuthority, AUTH);
  assert.ok(o.extensions.names.includes('someFutureExtension'));
  assert.equal(buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6 }, o).verdict, 'HIGH RISK');
  const hook = parseMintAccount(mintValue({ program: 'spl-token-2022', owner: TOKEN_2022_PROGRAM, extensions: [{ extension: 'transferHook', state: { authority: AUTH, programId: AUTH } }] }), 'x');
  assert.equal(hook.extensions.transferHook.programId, AUTH);
  assert.ok(buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6 }, hook).findings.some((f) => f.code === 'transfer_hook'));
});

test('non-mint accounts and missing accounts raise a 422 error', () => {
  assert.throws(() => parseMintAccount(null, 'x'), (e) => e instanceof NotAMintError && e.status === 422);
  const tokenAccount = { owner: TOKEN_PROGRAM, data: { program: 'spl-token', parsed: { type: 'account', info: {} } } };
  assert.throws(() => parseMintAccount(tokenAccount, 'x'), NotAMintError);
  const wallet = { owner: '11111111111111111111111111111111', data: ['', 'base64'] };
  assert.throws(() => parseMintAccount(wallet, 'x'), NotAMintError);
});

test('known stablecoin authorities are informational, unknown tokens get CAUTION', () => {
  const o = parseMintAccount(mintValue({ mintAuthority: AUTH, freezeAuthority: AUTH }), USDC);
  const stable = buildVerdict(USDC, { priceUsd: 1, reserveUsd: 2e8, volume24hUsd: 5e7, change24h: 0 }, o);
  assert.equal(stable.verdict, 'PASS');
  const other = buildVerdict('other', { priceUsd: 1, reserveUsd: 2e8, volume24hUsd: 5e7, change24h: 0 }, o);
  assert.equal(other.verdict, 'CAUTION');
});

test('market checks: no price, tiny reserve, low turnover, big move, missing on-chain data', () => {
  const clean = parseMintAccount(mintValue(), 'x');
  assert.equal(buildVerdict('x', { priceUsd: null }, clean).verdict, 'HIGH RISK');
  assert.equal(buildVerdict('x', { priceUsd: 1, reserveUsd: 5000, volume24hUsd: 1000 }, clean).verdict, 'HIGH RISK');
  const low = buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1000 }, clean);
  assert.ok(low.findings.some((f) => f.code === 'turnover_low'));
  assert.equal(low.verdict, 'CAUTION');
  assert.ok(buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6, change24h: -45 }, clean).findings.some((f) => f.code === 'volatile'));
  assert.equal(buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6 }, clean).verdict, 'PASS');
  const noChain = buildVerdict('x', { priceUsd: 1, reserveUsd: 5e6, volume24hUsd: 1e6 }, null);
  assert.equal(noChain.verdict, 'CAUTION');
  assert.ok(noChain.findings.some((f) => f.code === 'onchain_unavailable'));
  assert.ok(buildVerdict('x', { priceUsd: 1, reserveUsd: null }, clean).findings.some((f) => f.code === 'reserve_unknown'));
});

test('inspect computes turnover and the 2% reserve size', () => {
  const r = inspect({ mint: 'x', symbol: 'X', market: { priceUsd: 1, reserveUsd: 200000, volume24hUsd: 100000, change24h: 1 }, onchain: null, dataMode: 'onchain' });
  assert.equal(r.turnover, 0.5);
  assert.equal(r.maxPositionUsd, 4000);
  assert.equal(r.thinLiquidity, false);
  const none = inspect({ mint: 'x', symbol: 'X', market: { priceUsd: 1 }, onchain: null, dataMode: 'fallback' });
  assert.equal(none.turnover, null);
  assert.deepEqual(none.exampleSizes, []);
});
