# Solana Risk Lens

Read-only portfolio risk terminal for Solana wallets, with pre-trade checks before you buy a token.
[Data provided by CoinGecko](https://www.coingecko.com).

- **Live demo:** [https://solana-risk-lens.vercel.app](https://solana-risk-lens.vercel.app)
- **Demo video:** [https://youtu.be/6TNaoQ8WDkk](https://youtu.be/6TNaoQ8WDkk)

Solana Risk Lens answers four questions that a mark-to-market balance hides:

1. **What would I actually get if I had to exit?** Paper value vs Realizable Exit Value, with a Liquidation Haircut and a TWAP plan per position.
2. **Is this token safe to touch?** A Pre-Trade Safety Verdict that combines CoinGecko market data with the on-chain mint account: SPL Token vs Token-2022, mint and freeze authority, transfer fee, permanent delegate and other extensions.
3. **Does the portfolio respect my risk policy?** Editable Treasury & Trader Risk Policy with PASS or BREACH per rule, and an Actionable Rebalance Plan with exact USD and units to sell.
4. **How much SOL risk am I really carrying?** SOL 7-day trend and volatility, asset tiers, and a Portfolio SOL-Beta Multiplier used in stress scenarios.

The app never connects a wallet, never asks for a private key and never signs or sends a transaction. It only reads public data.

## Quick start

Requirements: Node.js 18 or newer. There are zero npm dependencies.

```bash
npm test            # 66 offline tests
cp .env.example .env
npm start           # http://localhost:3000
```

Without a key, use the three sample wallets (they run fully offline):

| Sample wallet | What it shows |
| --- | --- |
| Balanced DeFi Trader | Healthy mix, one micro-cap below the reserve floor, small haircut |
| Over-Concentrated Memecoin Degen | Four policy breaches, a 14% single-exit haircut, a Token-2022 tax token |
| DAO Treasury | Large JTO and PYTH positions that break the haircut cap and need a TWAP exit |

Sample data is illustrative. MOONPUP, MICRO, RUGTAX and DEEPX are fictional tokens used to show the inspector. Add `COINGECKO_API_KEY` to `.env` for live mainnet analysis.

## Interface

Dark Terminal is the default theme and Light Report is one click away (saved in `localStorage`). Both are pure CSS custom properties on `html[data-theme]`.

| Tab | Contents |
| --- | --- |
| Overview & Risk Guardrails | Paper vs realizable KPI, risk score meter, SOL-beta, stablecoin buffer, editable risk policy with PASS or BREACH, SOL 7-day trend, asset tiers |
| Positions & Slippage Haircut | Per-position paper value, realizable value, haircut, TWAP slices, pool reserve and flags, with an Inspect button per token |
| Pre-Trade Mint & Pool Inspector | Safety verdict, mint account details, exit estimate by trade size, findings, position sizing |
| Stress Test & Rebalance Plan | Scenario P/L, rebalance trades, policy after the plan |

CSV and JSON exports carry the CoinGecko attribution line.

## Architecture

```
server.js            HTTP server (node:http), routes, caching, sample mode, Vercel Node handler
lib/risk.js          Analytics, shared by server and browser (UMD, served at /shared/risk.js)
lib/inspector.js     Mint account parser and Pre-Trade Safety Verdict
lib/sources.js       CoinGecko and Solana JSON-RPC clients, fallback logic
lib/base58.js        Base58 decoder and 32-byte public key validation
lib/cache.js         In-memory TTL cache with an entry limit
public/              index.html, style.css, app.js (no framework, no CDN)
fixtures/samples.json  Three sample wallets, sample tokens, sample SOL series
scripts/             record-demo.js (video and screenshots), captions.js
test/                node:test suites, all offline (mocked upstream in fixtures/mock-upstream.js)
```

Data flow for a live wallet:

1. `getBalance` and `getTokenAccountsByOwner` (SPL Token and Token-2022 programs) read balances. NFTs (decimals 0, amount 1) are skipped.
2. CoinGecko onchain token prices return price, 24h change, total pool reserve and 24h volume per mint, 30 mints per call.
3. CoinGecko `/coins/solana/market_chart` returns 7 daily SOL prices for the volatility and beta panels.
4. `lib/risk.js` builds the analysis. The browser receives the raw positions as well, so editing a policy limit recomputes every rule locally with the same code, without another API call.

## Formulas

All model outputs below are **estimates**. They are labelled as such in the UI and exports.

### Risk score (0 to 100)

```
score = 100 x (0.35 x HHI + 0.30 x (1 - stableShare) + 0.25 x illiquidShare + 0.10 x min(1, |weighted 24h change| / 20))
```

- HHI: Herfindahl index of priced position weights (1 means one position).
- illiquidShare: weight of positions with pool reserve below $100,000 or a position above 2% of its pool reserve.
- Labels: Low below 30, Moderate below 60, High from 60.

### Exit slippage and Liquidation Haircut (constant-product model)

The CoinGecko total pool reserve `R` (USD) is treated as one 50/50 x*y=k pool, so the token side holds `depth = R / 2`. Selling a position worth `v` at the current price:

```
haircut      = v / (depth + v)
realizable   = v x depth / (depth + v)
```

Assumptions: no swap fee, no concentrated liquidity, no routing across pools or venues, and the aggregate reserve behaves as one pool. Native SOL has no single pool figure and is assumed deep (haircut 0). Tokens without reserve data are counted at paper value and flagged as unmodelled.

### TWAP slices

Each slice should move the price by less than 1% (`s = 0.01`):

```
maxSlice   = depth x s / (1 - s)
slices     = ceil(v / maxSlice)
twapValue  = v x depth / (depth + v / slices)
```

This assumes arbitrage refills the pool between slices. It shows how to split an exit, not a guaranteed fill price.

### SOL market statistics

From the daily closes `p0..pn` returned by `market_chart` (7 days, interval daily):

- 7d change = `pn / p0 - 1`
- daily log returns `r = ln(p_i / p_(i-1))`, realized daily volatility = sample standard deviation of `r`
- annualized volatility = daily volatility x sqrt(365)
- max drawdown and worst day from the same series

Seven or eight points give a rough volatility estimate only. When the chart is unavailable or rate limited (HTTP 429), the panel falls back to the 24h change.

### Asset tiers and Portfolio SOL-Beta Multiplier

| Tier | Rule | Assumed beta to SOL |
| --- | --- | --- |
| Core SOL | native SOL, wrapped SOL, mSOL | 1.0 |
| Stablecoins | USDC, USDT, PYUSD | 0 |
| Liquid DeFi | pool reserve at or above $1,000,000 | 1.3 |
| Long-Tail Micro-Cap | everything else | 2.0 |

```
SOL-beta multiplier = sum over positions of (weight x tier beta)
```

Tier betas are fixed assumptions, not regressions. The stress tab applies the multiplier to a SOL -10% move and to the worst SOL day in the window.

### Risk policy rules

| Rule | Default | Check |
| --- | --- | --- |
| Max single asset weight | 35% | largest non-stable position weight |
| Min stablecoin buffer | 15% | stablecoin share of paper value |
| Min pool reserve | $100,000 | every non-stable, non-core token with a known reserve |
| Max liquidation haircut | 3% | single-exit haircut of every position with reserve data |

### Rebalance plan

For each non-stable position the target value is the smallest of: the weight cap, zero when the pool reserve is below the floor, and the largest value that stays within the haircut cap, `depth x h / (1 - h)`. Proceeds go to stablecoins. If the stablecoin buffer is still short, the remaining volatile positions are reduced pro rata. Each trade lists USD, units, target weight, TWAP slices and the estimated haircut of the sale. The plan is re-evaluated and every rule passes after it (covered by a test over 300 random portfolios and policies).

### Pre-Trade Safety Verdict

The worst finding wins.

| Level | Triggers |
| --- | --- |
| HIGH RISK | transfer fee at or above 5%, permanent delegate, non-transferable, default account state frozen, pool reserve below $10,000, no CoinGecko price |
| CAUTION | any transfer fee, transfer hook, active mint authority, active freeze authority (informational for known stablecoin issuers), reserve below $100,000 or unknown, turnover (24h volume / reserve) above 5x or below 0.02x, 24h move above 30%, on-chain data unavailable |
| PASS | none of the above |

Token-2022 fields are read from `getAccountInfo` with `jsonParsed` encoding, where each extension is `{ "extension": "<camelCaseName>", "state": { ... } }`. The transfer fee uses the higher of `olderTransferFee` and `newerTransferFee` (`transferFeeBasisPoints`, `maximumFee`), because the newer fee takes effect at its epoch. A `maximumFee` near the u64 maximum is shown as no practical maximum.

### Position sizing

```
size = portfolio x risk% / stop%, capped at 2% of the pool reserve when the reserve is known
```

## CoinGecko API usage

| Endpoint | Parameters | Used for |
| --- | --- | --- |
| `/onchain/simple/networks/solana/token_price/{addresses}` | `include_24hr_vol`, `include_24hr_price_change`, `include_total_reserve_in_usd` | price, 24h change, pool reserve, 24h volume (30 addresses per call) |
| `/onchain/networks/solana/tokens/multi/{addresses}` | none | token symbols |
| `/simple/token_price/solana` | `contract_addresses`, `vs_currencies=usd`, `include_24hr_change`, `include_24hr_vol` | fallback prices when onchain endpoints return 401, 403 or 404 (no reserve in this mode) |
| `/coins/solana/contract/{mint}` | none | fallback symbol |
| `/simple/price` | `ids=solana`, `vs_currencies=usd`, `include_24hr_change`, `include_24hr_vol` | SOL price |
| `/coins/solana/market_chart` | `vs_currency=usd`, `days=7`, `interval=daily` | SOL 7-day series |

Demo keys use `https://api.coingecko.com/api/v3` with the `x-cg-demo-api-key` header. Set `COINGECKO_PLAN=pro` for `pro-api.coingecko.com` and `x-cg-pro-api-key`. The Demo plan allows about 100 calls per minute, so the server caches wallet reads and token checks for 60 seconds (200 entries) and the SOL chart for 10 minutes. A 429 is shown to the user as a rate-limit message and is never hidden behind the fallback.

## Solana JSON-RPC usage

| Method | Parameters | Used for |
| --- | --- | --- |
| `getBalance` | wallet, `commitment: confirmed` | SOL balance |
| `getTokenAccountsByOwner` | wallet, `programId` `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` (SPL Token) and `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` (Token-2022), `encoding: jsonParsed` | token balances |
| `getAccountInfo` | mint, `encoding: jsonParsed` | owner program, authorities, decimals, supply, Token-2022 extensions |

Addresses are validated by decoding base58 and requiring exactly 32 bytes.

## Server API

| Route | Description |
| --- | --- |
| `GET /api/health` | version, whether a CoinGecko key is set, sample profiles |
| `GET /api/samples` | sample wallets and sample mints |
| `GET /api/portfolio?address=...` | live analysis (needs a key). Optional policy overrides: `maxSingleWeightPct`, `minStablePct`, `minPoolReserveUsd`, `maxHaircutPct` |
| `GET /api/portfolio?sample=balanced\|degen\|dao` | sample analysis, no key needed |
| `GET /api/token-check?mint=...` | live pre-trade check. 422 when the address is not a mint |
| `GET /api/token-check?mint=...&sample=1` | sample pre-trade check |

A valid wallet with no priced holdings returns `empty: true` with an explanatory note, and the UI shows an informational panel instead of an empty table.

## Deployment

### Vercel (live deployment)

1. Import this repository into Vercel (Node runtime). `server.js` exports a default HTTP handler compatible with Vercel Node functions.
2. Add environment variables in Project Settings: `COINGECKO_API_KEY`, `COINGECKO_PLAN` (`demo` or `pro`), and `SOLANA_RPC_URL` (`https://api.mainnet-beta.solana.com`).
3. After deploy, open `/api/health` and verify `ok: true` and `coingeckoKey: true`.

### Render (alternative via Blueprint)

1. In Render choose New, then Blueprint, and select the repository. `render.yaml` defines the service and runs `npm test` during build.
2. Enter `COINGECKO_API_KEY` when prompted (marked `sync: false`, never stored in the repository).

## Screenshots and demo video

Watch the walkthrough video on YouTube: [https://youtu.be/6TNaoQ8WDkk](https://youtu.be/6TNaoQ8WDkk) (also stored locally as `demo_video.mp4`, 1920x1080, 2:30 with burned-in captions).

| File | View |
| --- | --- |
| [docs/01-overview-dark.png](docs/01-overview-dark.png) | Overview & Risk Guardrails, Dark Terminal |
| [docs/02-pretrade-inspector.png](docs/02-pretrade-inspector.png) | Pre-Trade Inspector on a Token-2022 tax token |
| [docs/03-slippage-rebalance.png](docs/03-slippage-rebalance.png) | Stress Test & Rebalance Plan |
| [docs/04-light-mode.png](docs/04-light-mode.png) | Light Report theme |

Both the screenshots and the video are reproduced by one script that drives the app in sample mode:

```bash
npm i --no-save playwright
npx playwright install chromium
npm run demo:record      # needs FFmpeg on PATH for the captions and MP4
```

## Tests

`npm test` runs 66 offline tests with mocked CoinGecko and RPC responses: base58 and program ID validation, exit model and TWAP, Token-2022 parsing and verdicts, policy and rebalance (including randomized checks), SOL statistics and fallback, server routes and sample wallets, static UI checks and the demo caption builder.

## Changelog

### 2.0.0

- Fixed: the SPL Token program ID in v1 was wrong (it decoded to 33 bytes), which broke live token balance reads. It is now `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, and address validation decodes base58 to exactly 32 bytes.
- Fixed: `[hidden]` now always hides elements; empty wallets show an informational state; Render builds run `npm test`; `server.js` exports a default HTTP handler for Vercel Node runtime.
- New: exit slippage and TWAP model, Token-2022 and authority inspector, risk policy with rebalance plan, SOL-beta and tiers, terminal UI with themes and tabs, three sample wallets, CSV and JSON exports, demo recording script.

## Disclaimer

Educational analytics, not financial advice. All model outputs are estimates based on the stated assumptions and on third-party data.

[Data provided by CoinGecko](https://www.coingecko.com).
