'use strict';

/*
 * Pre-trade mint inspector. Parses a getAccountInfo (encoding jsonParsed) result for a mint and combines it
 * with CoinGecko market data into a Pre-Trade Safety Verdict. Pure functions, no I/O.
 * Field names follow the Solana account decoder for SPL Token and Token-2022 (extensions are tagged
 * { extension, state } in camelCase).
 */

const { STABLE_MINTS, THIN_RESERVE_USD, EXIT_IMPACT_SHARE, exitModel } = require('./risk');

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const UNCAPPED_FEE = 1e18; // maximumFee at or above this is effectively uncapped (u64 max is about 1.8e19)

const LEVEL = { PASS: 0, CAUTION: 1, 'HIGH RISK': 2 };

class NotAMintError extends Error {
  constructor(message) {
    super(message);
    this.status = 422;
  }
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseTransferFee(state, decimals) {
  const older = state.olderTransferFee || {};
  const newer = state.newerTransferFee || {};
  const olderBps = num(older.transferFeeBasisPoints) || 0;
  const newerBps = num(newer.transferFeeBasisPoints) || 0;
  // The newer fee takes effect from its epoch; the higher of the two is the conservative figure.
  const bps = Math.max(olderBps, newerBps);
  const rawMax = num(newerBps >= olderBps ? newer.maximumFee : older.maximumFee);
  const uncapped = rawMax === null || rawMax >= UNCAPPED_FEE;
  return {
    feeBps: bps,
    feePct: bps / 100,
    olderFeeBps: olderBps,
    newerFeeBps: newerBps,
    newerEpoch: num(newer.epoch),
    maximumFeeRaw: rawMax === null ? null : String(newer.maximumFee !== undefined ? newer.maximumFee : older.maximumFee),
    maximumFeeTokens: uncapped || typeof decimals !== 'number' ? null : rawMax / 10 ** decimals,
    uncapped,
    authority: state.transferFeeConfigAuthority || null,
  };
}

/**
 * Normalises a getAccountInfo value for a mint.
 * Throws NotAMintError when the account does not exist or is not a token mint.
 */
function parseMintAccount(value, mint) {
  if (!value) throw new NotAMintError('No account exists at this address on Solana mainnet.');
  const owner = value.owner;
  const data = value.data;
  const parsed = data && typeof data === 'object' && !Array.isArray(data) ? data.parsed : null;
  if ((owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) || !parsed || parsed.type !== 'mint') {
    throw new NotAMintError('This address is not an SPL token mint. Paste the token mint address, not a wallet or token account.');
  }
  const info = parsed.info || {};
  const decimals = num(info.decimals);
  const exts = Array.isArray(info.extensions) ? info.extensions : [];
  const ext = { names: [], transferFee: null, permanentDelegate: null, transferHook: null, defaultFrozen: false, nonTransferable: false, mintCloseAuthority: null };
  for (const e of exts) {
    const name = e && e.extension;
    if (!name) continue;
    ext.names.push(name);
    const state = e.state || {};
    if (name === 'transferFeeConfig') ext.transferFee = parseTransferFee(state, decimals);
    else if (name === 'permanentDelegate') ext.permanentDelegate = state.delegate || null;
    else if (name === 'transferHook') ext.transferHook = { programId: state.programId || null, authority: state.authority || null };
    else if (name === 'defaultAccountState') ext.defaultFrozen = String(state.accountState || '').toLowerCase() === 'frozen';
    else if (name === 'nonTransferable') ext.nonTransferable = true;
    else if (name === 'mintCloseAuthority') ext.mintCloseAuthority = state.closeAuthority || null;
  }
  // A transfer hook with no program set does nothing.
  if (ext.transferHook && !ext.transferHook.programId) ext.transferHook = null;
  // A permanent delegate set to null is disabled.
  if (!ext.permanentDelegate) ext.permanentDelegate = null;

  const supplyRaw = info.supply !== undefined ? String(info.supply) : null;
  return {
    mint,
    program: owner === TOKEN_2022_PROGRAM ? 'Token-2022' : 'SPL Token',
    programId: owner,
    mintAuthority: info.mintAuthority || null,
    mintAuthorityStatus: info.mintAuthority ? 'Active' : 'Renounced',
    freezeAuthority: info.freezeAuthority || null,
    freezeAuthorityStatus: info.freezeAuthority ? 'Active' : 'Disabled',
    decimals,
    supplyRaw,
    supply: supplyRaw !== null && decimals !== null ? Number(supplyRaw) / 10 ** decimals : null,
    isInitialized: info.isInitialized !== false,
    extensions: ext,
  };
}

/**
 * Pre-Trade Safety Verdict. Each check adds a finding; the worst level wins.
 * market: { priceUsd, change24h, reserveUsd, volume24hUsd } from CoinGecko (any field may be null).
 * onchain: parseMintAccount output, or null when the RPC lookup failed.
 */
function buildVerdict(mint, market, onchain, onchainNote) {
  const findings = [];
  const add = (level, code, text) => findings.push({ level, code, text });
  const m = market || {};
  const known = STABLE_MINTS.has(mint);

  if (onchain) {
    const ex = onchain.extensions;
    if (ex.transferFee && ex.transferFee.feeBps > 0) {
      const t = ex.transferFee;
      const maxTxt = t.uncapped ? 'no practical maximum' : `maximum ${t.maximumFeeTokens} tokens per transfer`;
      add(t.feeBps >= 500 ? 'HIGH RISK' : 'CAUTION', 'transfer_fee', `Token-2022 transfer fee of ${t.feePct}% (${maxTxt}). Every buy, sell and transfer pays it.`);
    }
    if (ex.permanentDelegate) add('HIGH RISK', 'permanent_delegate', 'Permanent delegate is set: that key can move or burn tokens from any holder account.');
    if (ex.nonTransferable) add('HIGH RISK', 'non_transferable', 'Token is non-transferable, so it cannot be sold.');
    if (ex.defaultFrozen) add('HIGH RISK', 'default_frozen', 'New token accounts start frozen; holders depend on the freeze authority to thaw them.');
    if (ex.transferHook) add('CAUTION', 'transfer_hook', 'Transfer hook program runs on every transfer and can block or change transfers.');
    if (onchain.mintAuthority) add(known ? 'PASS' : 'CAUTION', 'mint_authority', known ? 'Mint authority active (expected for a regulated stablecoin issuer).' : 'Mint authority is active: supply can still be increased.');
    else add('PASS', 'mint_authority', 'Mint authority renounced: supply is fixed.');
    if (onchain.freezeAuthority) add(known ? 'PASS' : 'CAUTION', 'freeze_authority', known ? 'Freeze authority active (expected for a regulated stablecoin issuer).' : 'Freeze authority is active: holder accounts can be frozen.');
    else add('PASS', 'freeze_authority', 'Freeze authority disabled.');
  } else {
    add('CAUTION', 'onchain_unavailable', onchainNote || 'On-chain mint data could not be read, so authorities and Token-2022 extensions are unverified.');
  }

  if (typeof m.priceUsd !== 'number') {
    add('HIGH RISK', 'no_price', 'CoinGecko has no USD price for this mint, so there is no verified market to exit into.');
  }
  if (typeof m.reserveUsd === 'number') {
    if (m.reserveUsd < 10000) add('HIGH RISK', 'reserve_tiny', `Pool reserve is only $${Math.round(m.reserveUsd).toLocaleString('en-US')}.`);
    else if (m.reserveUsd < THIN_RESERVE_USD) add('CAUTION', 'reserve_thin', `Pool reserve below $${THIN_RESERVE_USD.toLocaleString('en-US')}.`);
    else add('PASS', 'reserve_ok', 'Pool reserve above the thin liquidity line.');
    if (typeof m.volume24hUsd === 'number' && m.reserveUsd > 0) {
      const turnover = m.volume24hUsd / m.reserveUsd;
      if (turnover > 5) add('CAUTION', 'turnover_high', `24h volume is ${turnover.toFixed(1)}x the pool reserve, which often signals wash trading or a fast-moving pool.`);
      else if (turnover < 0.02) add('CAUTION', 'turnover_low', `24h volume is only ${(turnover * 100).toFixed(2)}% of the reserve, so the pool is barely traded.`);
    }
  } else if (typeof m.priceUsd === 'number') {
    add('CAUTION', 'reserve_unknown', 'Pool reserve is not available (fallback mode or no indexed pool).');
  }
  if (typeof m.change24h === 'number' && Math.abs(m.change24h) > 30) {
    add('CAUTION', 'volatile', `Price moved ${m.change24h.toFixed(1)}% in 24 hours.`);
  }

  const worst = findings.reduce((w, f) => (LEVEL[f.level] > LEVEL[w] ? f.level : w), 'PASS');
  return { verdict: worst, findings };
}

/** Full pre-trade report from market and on-chain data. */
function inspect({ mint, symbol, market, onchain, dataMode, onchainNote }) {
  const m = market || {};
  const reserve = typeof m.reserveUsd === 'number' ? m.reserveUsd : null;
  const turnover = reserve && typeof m.volume24hUsd === 'number' ? m.volume24hUsd / reserve : null;
  const { verdict, findings } = buildVerdict(mint, m, onchain, onchainNote);
  const exampleSizes = reserve ? [1000, 10000, 50000].map((v) => ({ sizeUsd: v, ...exitModel(v, reserve) })) : [];
  return {
    mint,
    symbol,
    priceUsd: typeof m.priceUsd === 'number' ? m.priceUsd : null,
    change24h: typeof m.change24h === 'number' ? m.change24h : null,
    reserveUsd: reserve,
    volume24hUsd: typeof m.volume24hUsd === 'number' ? m.volume24hUsd : null,
    turnover: turnover === null ? null : Math.round(turnover * 1000) / 1000,
    reserveAvailable: reserve !== null,
    thinLiquidity: reserve === null ? null : reserve < THIN_RESERVE_USD,
    maxPositionUsd: reserve === null ? null : Math.round(reserve * EXIT_IMPACT_SHARE * 100) / 100,
    exampleSizes,
    onchain,
    verdict,
    findings,
    dataMode,
  };
}

module.exports = { parseMintAccount, buildVerdict, inspect, NotAMintError, TOKEN_PROGRAM, TOKEN_2022_PROGRAM };
