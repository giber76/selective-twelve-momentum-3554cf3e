# selective-twelve-momentum-3554cf3e

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

**Selective Twelve Momentum** — a deterministic, paper-only hourly trading bot for
make.fun's `solana-bars-1h` replay template (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF; long only, no leverage, no network, no secrets).

## Strategy

- **Starter:** buys a tiny equal slice (1.5% of equity) of every symbol on the
  first tradable bar, keeping some exposure while history builds and making the
  minimum-trades guardrail reachable even in a flat window.
- **Score (every 12 bars):** `0.3 * return(6 bars) + 0.7 * return(12 bars)`.
- **Selection:** only symbols scoring above +1.5% are eligible; holds at most the
  top 4. If nothing clears the bar, the target is cash.
- **Sizing:** gross exposure scales with breadth (share of symbols with a
  positive score): `98% * (0.4 + 0.6 * breadth)`, split equally, each position
  capped at 24.5% of equity.
- **Execution hygiene:** 1%-of-equity no-trade band to avoid fee churn; sells are
  sent first and buys follow on the next bar once proceeds are in cash.

Parameters were chosen on the kit's dev window plus rolling 72-bar slices of it,
where this configuration beat the buy-and-hold baseline in most slices with a
much smaller worst slice than always-invested momentum, while still going ~98%
gross into the top-4 trending symbols in a broad rally.

## Layout

- `main.ts` — the bot (Node 22 runs the TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied verbatim.
- `LICENSE` — MIT.
