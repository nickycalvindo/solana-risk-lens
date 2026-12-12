'use strict';

const { isSolanaAddress } = require('./base58');
const { parseMintAccount, inspect, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } = require('./inspector');

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const BATCH = 30;      // addresses per CoinGecko onchain call (documented limit on Demo)
const MAX_TOKENS = 90; // keeps one analysis within Demo plan rate limits

function coingeckoConfig(env) {
  const pro = env.COINGECKO_PLAN === 'pro';
  return {
    base: pro ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3',
    header: pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key',
    key: env.COINGECKO_API_KEY || '',
  };
}

async function getJson(fetchImpl, url, init) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    const err = new Error(`Upstream ${res.status} for ${new URL(url).host}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function rpc(fetchImpl, rpcUrl, method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const json = await getJson(fetchImpl, rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`);
  return json.result;
}

/** Reads SOL and SPL balances (Token and Token-2022) for a wallet. Read only, no signing. */
async function readWallet(fetchImpl, rpcUrl, owner) {
  const [bal, legacy, t22] = await Promise.all([
    rpc(fetchImpl, rpcUrl, 'getBalance', [owner, { commitment: 'confirmed' }]),
    rpc(fetchImpl, rpcUrl, 'getTokenAccountsByOwner', [owner, { programId: TOKEN_PROGRAM }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
    rpc(fetchImpl, rpcUrl, 'getTokenAccountsByOwner', [owner, { programId: TOKEN_2022_PROGRAM }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
  ]);

  const byMint = new Map();
  for (const acc of [...(legacy.value || []), ...(t22.value || [])]) {
    const info = acc.account && acc.account.data && acc.account.data.parsed && acc.account.data.parsed.info;
    if (!info || !info.tokenAmount) continue;
    const amount = Number(info.tokenAmount.uiAmountString);
    const decimals = info.tokenAmount.decimals;
    if (!(amount > 0)) continue;
    if (decimals === 0 && amount <= 1) continue; // skip likely NFTs
    byMint.set(info.mint, (byMint.get(info.mint) || 0) + amount);
  }

  const tokens = [...byMint.entries()]
    .map(([mint, amount]) => ({ mint, amount }))
    .slice(0, MAX_TOKENS);
  return { sol: (bal.value || 0) / 1e9, tokens, truncated: byMint.size > MAX_TOKENS };
}

// HTTP statuses that mean the onchain endpoint is not available on the current plan or key.
const FALLBACK_STATUSES = new Set([401, 403, 404]);
const FALLBACK_NOTE = 'Fallback mode: prices from CoinGecko /simple/token_price. Pool reserve data is not available in this mode, so liquidity flags and the reserve cap are not applied.';

function cgHeaders(cg) {
  return { accept: 'application/json', [cg.header]: cg.key };
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function onchainPrices(fetchImpl, cg, chunk) {
  const url = `${cg.base}/onchain/simple/networks/solana/token_price/${chunk.join(',')}`
    + '?include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true';
  const json = await getJson(fetchImpl, url, { headers: cgHeaders(cg) });
  const a = (json.data && json.data.attributes) || {};
  const out = {};
  for (const m of chunk) {
    out[m] = {
      priceUsd: numOrNull(a.token_prices && a.token_prices[m]),
      change24h: numOrNull(a.h24_price_change_percentage && a.h24_price_change_percentage[m]),
      reserveUsd: numOrNull(a.total_reserve_in_usd && a.total_reserve_in_usd[m]),
      volume24hUsd: numOrNull(a.h24_volume_usd && a.h24_volume_usd[m]),
    };
  }
  return out;
}

/** Standard endpoint used when the onchain endpoint is refused. It has no pool reserve field. */
async function simpleTokenPrices(fetchImpl, cg, chunk) {
  const url = `${cg.base}/simple/token_price/solana?contract_addresses=${chunk.join(',')}`
    + '&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true';
  const json = await getJson(fetchImpl, url, { headers: cgHeaders(cg) });
  // Match keys case-insensitively in case the API normalises the address case.
  const byLower = new Map(Object.entries(json || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const out = {};
  for (const m of chunk) {
    const row = (json && json[m]) || byLower.get(m.toLowerCase()) || {};
    out[m] = { priceUsd: numOrNull(row.usd), change24h: numOrNull(row.usd_24h_change), reserveUsd: null, volume24hUsd: numOrNull(row.usd_24h_vol) };
  }
  return out;
}

/**
 * Prices, 24h change and pool reserve for Solana token mints.
 * Tries CoinGecko onchain data first and falls back to /simple/token_price on 401, 403 or 404.
 * Returns { prices, dataMode } where dataMode is 'onchain' or 'fallback'.
 */
async function priceTokens(fetchImpl, cg, mints) {
  const prices = {};
  let dataMode = 'onchain';
  for (let i = 0; i < mints.length; i += BATCH) {
    const chunk = mints.slice(i, i + BATCH);
    if (dataMode === 'onchain') {
      try {
        Object.assign(prices, await onchainPrices(fetchImpl, cg, chunk));
        continue;
      } catch (e) {
        if (!FALLBACK_STATUSES.has(e.status)) throw e;
        dataMode = 'fallback';
      }
    }
    Object.assign(prices, await simpleTokenPrices(fetchImpl, cg, chunk));
  }
  return { prices, dataMode };
}

/** Token symbols from CoinGecko onchain token data. Failures fall back to a shortened mint. */
async function tokenSymbols(fetchImpl, cg, mints) {
  const out = {};
  for (let i = 0; i < mints.length; i += BATCH) {
    const chunk = mints.slice(i, i + BATCH);
    try {
      const url = `${cg.base}/onchain/networks/solana/tokens/multi/${chunk.join(',')}`;
      const json = await getJson(fetchImpl, url, { headers: cgHeaders(cg) });
      for (const t of json.data || []) {
        const at = t.attributes || {};
        if (at.address && at.symbol) out[at.address] = String(at.symbol).slice(0, 16);
      }
    } catch (e) {
      // Symbols are cosmetic; prices still come from priceTokens.
    }
  }
  return out;
}

async function solPrice(fetchImpl, cg) {
  const url = `${cg.base}/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true`;
  const json = await getJson(fetchImpl, url, { headers: cgHeaders(cg) });
  const s = json.solana || {};
  return {
    priceUsd: typeof s.usd === 'number' ? s.usd : null,
    change24h: typeof s.usd_24h_change === 'number' ? s.usd_24h_change : null,
    volume24hUsd: typeof s.usd_24h_vol === 'number' ? s.usd_24h_vol : null,
  };
}

/**
 * SOL daily prices for the last 7 days from CoinGecko /coins/solana/market_chart.
 * Returns the raw [timestamp_ms, price] array, or null on any error (429 included) so the caller
 * can fall back to the 24h change.
 */
async function solMarketChart(fetchImpl, cg) {
  try {
    const url = `${cg.base}/coins/solana/market_chart?vs_currency=usd&days=7&interval=daily`;
    const json = await getJson(fetchImpl, url, { headers: cgHeaders(cg) });
    return Array.isArray(json && json.prices) ? json.prices : null;
  } catch (e) {
    return null;
  }
}

/** Mint account through getAccountInfo with jsonParsed encoding. Read only. */
async function readMint(fetchImpl, rpcUrl, mint) {
  const result = await rpc(fetchImpl, rpcUrl, 'getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return parseMintAccount(result && result.value, mint);
}

function shortMint(m) {
  return `${m.slice(0, 4)}..${m.slice(-4)}`;
}

/** Builds the position list that lib/risk.js analyses. */
async function loadPortfolio(fetchImpl, env, owner) {
  const cg = coingeckoConfig(env);
  const rpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const wallet = await readWallet(fetchImpl, rpcUrl, owner);
  const mints = wallet.tokens.map((t) => t.mint);
  const [priced, symbols, sol] = await Promise.all([
    mints.length ? priceTokens(fetchImpl, cg, mints) : { prices: {}, dataMode: 'onchain' },
    mints.length ? tokenSymbols(fetchImpl, cg, mints) : {},
    solPrice(fetchImpl, cg),
  ]);

  const positions = [];
  if (wallet.sol > 0) {
    positions.push({ mint: 'native', symbol: 'SOL', amount: wallet.sol, isNative: true, priceUsd: sol.priceUsd, change24h: sol.change24h, reserveUsd: null, volume24hUsd: sol.volume24hUsd });
  }
  for (const t of wallet.tokens) {
    const p = priced.prices[t.mint] || {};
    positions.push({
      mint: t.mint,
      symbol: t.mint === WSOL_MINT ? 'WSOL' : symbols[t.mint] || shortMint(t.mint),
      amount: t.amount,
      isNative: false,
      priceUsd: p.priceUsd == null ? null : p.priceUsd,
      change24h: p.change24h == null ? null : p.change24h,
      reserveUsd: p.reserveUsd == null ? null : p.reserveUsd,
      volume24hUsd: p.volume24hUsd == null ? null : p.volume24hUsd,
    });
  }
  return {
    positions,
    solChange24h: sol.change24h,
    truncated: wallet.truncated,
    rpcHost: new URL(rpcUrl).host,
    dataMode: priced.dataMode,
    note: priced.dataMode === 'fallback' ? FALLBACK_NOTE : null,
  };
}

/** Symbol from the standard coin-by-contract endpoint, used when onchain token data is refused. */
async function contractSymbol(fetchImpl, cg, mint) {
  try {
    const json = await getJson(fetchImpl, `${cg.base}/coins/solana/contract/${mint}`, { headers: cgHeaders(cg) });
    return json && json.symbol ? String(json.symbol).toUpperCase().slice(0, 16) : null;
  } catch (e) {
    return null;
  }
}

/**
 * Pre-trade inspection for one Solana mint: CoinGecko price, 24h change, reserve and volume, plus the
 * on-chain mint account (program, authorities, Token-2022 extensions), combined into a safety verdict.
 * A missing price does not abort the check: it becomes a HIGH RISK finding. A non-mint address throws
 * NotAMintError (status 422). An RPC failure leaves onchain null and adds a CAUTION finding.
 */
async function checkToken(fetchImpl, env, mint) {
  const cg = coingeckoConfig(env);
  const rpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const onchainP = readMint(fetchImpl, rpcUrl, mint).then(
    (v) => ({ v }),
    (e) => (e.status === 422 ? Promise.reject(e) : { v: null }),
  );
  const [{ prices, dataMode }, symbols, chain] = await Promise.all([
    priceTokens(fetchImpl, cg, [mint]),
    tokenSymbols(fetchImpl, cg, [mint]),
    onchainP,
  ]);
  const market = prices[mint] || { priceUsd: null, change24h: null, reserveUsd: null, volume24hUsd: null };
  const symbol = symbols[mint] || (dataMode === 'fallback' ? await contractSymbol(fetchImpl, cg, mint) : null) || shortMint(mint);
  return {
    ...inspect({ mint, symbol, market, onchain: chain.v, dataMode }),
    note: dataMode === 'fallback' ? FALLBACK_NOTE : null,
  };
}

module.exports = {
  isSolanaAddress, coingeckoConfig, readWallet, readMint, priceTokens, tokenSymbols, solPrice, solMarketChart,
  loadPortfolio, checkToken, FALLBACK_NOTE, TOKEN_PROGRAM, TOKEN_2022_PROGRAM,
};
