'use strict';
// Shared mock of CoinGecko and Solana RPC responses, following the documented response shapes.

const OWNER = 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const THIN = 'SampLeThinPooLMint1111111111111111111111111';
const T22 = '2K3U1ejcViCsNmsbnNYmskPxqJoPXx2Cf8KLpRJEe37Z';
const NFT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

function tokenAcc(mint, ui, decimals) {
  return { account: { data: { parsed: { info: { mint, tokenAmount: { uiAmountString: String(ui), decimals } } } } } };
}

function mintAccount(owner, program, info) {
  return { owner, lamports: 1461600, executable: false, data: { program, parsed: { type: 'mint', info }, space: 82 } };
}

/**
 * opts: onchainStatus (onchain endpoints), chartStatus, rpcFail (getAccountInfo), emptyWallet,
 * accountInfo (override value), unknownProgram (records whether an unexpected programId was used).
 */
function mockUpstream(opts = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    const fail = (status) => ({ ok: false, status, json: async () => ({ status: { error_code: status } }) });
    if (init && init.method === 'POST') {
      const { method, params } = JSON.parse(init.body);
      if (method === 'getBalance') return ok({ result: { context: { slot: 1 }, value: opts.emptyWallet ? 0 : 2500000000 } });
      if (method === 'getTokenAccountsByOwner') {
        const pid = params[1].programId;
        if (pid !== SPL_TOKEN && pid !== TOKEN_2022) return ok({ error: { code: -32602, message: 'Invalid param: could not find program' } });
        if (opts.emptyWallet) return ok({ result: { value: [] } });
        if (pid === SPL_TOKEN) return ok({ result: { value: [tokenAcc(USDC, 150.5, 6), tokenAcc(THIN, 250000, 6), tokenAcc(NFT, 1, 0)] } });
        return ok({ result: { value: [tokenAcc(T22, 1000, 6)] } });
      }
      if (method === 'getAccountInfo') {
        if (opts.rpcFail) return fail(503);
        if (opts.accountInfo !== undefined) return ok({ result: { context: { slot: 1 }, value: opts.accountInfo } });
        const mint = params[0];
        if (mint === T22) {
          return ok({ result: { context: { slot: 1 }, value: mintAccount(TOKEN_2022, 'spl-token-2022', {
            decimals: 6, mintAuthority: OWNER, freezeAuthority: null, isInitialized: true, supply: '1000000000000',
            extensions: [{ extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: OWNER, withdrawWithheldAuthority: OWNER, withheldAmount: 0,
              olderTransferFee: { epoch: 1, maximumFee: 1000000000, transferFeeBasisPoints: 300 },
              newerTransferFee: { epoch: 1, maximumFee: 1000000000, transferFeeBasisPoints: 300 } } }],
          }) } });
        }
        return ok({ result: { context: { slot: 1 }, value: mintAccount(SPL_TOKEN, 'spl-token', { decimals: 6, mintAuthority: null, freezeAuthority: null, isInitialized: true, supply: '1' }) } });
      }
      return fail(400);
    }
    if (u.includes('/onchain/simple/networks/solana/token_price/')) {
      if (opts.onchainStatus && opts.onchainStatus !== 200) return fail(opts.onchainStatus);
      return ok({ data: { id: 'x', type: 'simple_token_price', attributes: {
        token_prices: { [USDC]: '1.0001', [THIN]: '0.004', [T22]: '0.5' },
        h24_price_change_percentage: { [USDC]: '0.02', [THIN]: '-12.5', [T22]: '3' },
        total_reserve_in_usd: { [USDC]: '900000000', [THIN]: '42000', [T22]: '2500000' },
        h24_volume_usd: { [USDC]: '300000000', [THIN]: '9000', [T22]: '800000' },
      } } });
    }
    if (u.includes('/onchain/networks/solana/tokens/multi/')) {
      if (opts.onchainStatus && opts.onchainStatus !== 200) return fail(opts.onchainStatus);
      return ok({ data: [{ attributes: { address: USDC, symbol: 'USDC' } }, { attributes: { address: THIN, symbol: 'THIN' } }, { attributes: { address: T22, symbol: 'TAX' } }] });
    }
    if (u.includes('/simple/token_price/solana')) {
      // Lower-case keys to exercise case-insensitive matching.
      return ok({ [USDC.toLowerCase()]: { usd: 0.9998, usd_24h_change: -0.01, usd_24h_vol: 250000000 }, [THIN]: { usd: 0.0041, usd_24h_change: -11.9, usd_24h_vol: 8000 } });
    }
    if (u.includes('/coins/solana/market_chart')) {
      if (opts.chartStatus && opts.chartStatus !== 200) return fail(opts.chartStatus);
      const t0 = 1796428800000;
      return ok({ prices: [150, 148, 152, 149, 147, 151, 146, 145].map((p, i) => [t0 + i * 86400000, p]), market_caps: [], total_volumes: [] });
    }
    if (u.includes('/simple/price')) return ok({ solana: { usd: 150, usd_24h_change: -1.5, usd_24h_vol: 3e9 } });
    if (u.includes('/coins/solana/contract/')) return ok({ symbol: 'thin' });
    return fail(404);
  };
  return { calls, fetchImpl };
}

module.exports = { mockUpstream, OWNER, USDC, THIN, T22, NFT, SPL_TOKEN, TOKEN_2022 };
