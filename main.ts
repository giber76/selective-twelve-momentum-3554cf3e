// Selective Twelve Momentum — hourly Solana paper-trading bot (bars-replay/v1).
//
// Idea: in a 72-hour long-only window the buy-and-hold baseline is beaten either by
// concentrating in the assets that are already trending, or by sitting in cash when
// nothing is. This bot does both, selectively:
//
//   - Starter: on the first tradable bar it buys a tiny equal slice (1.5% of equity)
//     of every symbol. That keeps some exposure while history builds and guarantees
//     the minimum-trades guardrail is reachable even in a flat/down window.
//   - Every 12 bars it scores each symbol by blended momentum
//     score = 0.3 * return(6 bars) + 0.7 * return(12 bars).
//   - Only symbols scoring above +1.5% are eligible; it holds at most the top 4.
//     If nothing clears the bar, the target is cash (starter slices are sold).
//   - Gross exposure scales with breadth (share of symbols with a positive score):
//     gross = 98% * (0.4 + 0.6 * breadth), split equally over the chosen symbols,
//     each capped at 24.5% of equity (under the 25% weight cap).
//   - A 1%-of-equity no-trade band avoids churn/fees on small drifts. Sells go out
//     first; buys follow on the next bar once proceeds are in cash (a sell's
//     proceeds never fund a buy in the same reply).
//
// Parameters were chosen on the kit's dev window plus rolling 72-bar slices of it:
// this configuration beat buy-and-hold in most slices with a far smaller worst
// slice and drawdown than always-invested momentum, while still going ~98% gross
// into the top-4 trending symbols in a broad rally. Deterministic: no clock,
// no randomness, no network — decisions depend only on bar closes and account state.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_BPS = 150; // 1.5% of equity per symbol at the start
const REBALANCE_EVERY = 12; // bars between target recomputations
const SCORE_THRESHOLD = 0.015; // +1.5% blended momentum to be eligible
const TOP_N = 4;
const MAX_WEIGHT_BPS = 2450;
const BAND_BPS = 100; // 1% of equity no-trade band
const MAX_SLIPPAGE_BPS = 500;

/** Close history per symbol (as numbers; only ratios are used). */
const history = new Map<string, number[]>();
let started = false;
let nextRebalance = Number.POSITIVE_INFINITY;
/** Target weights (bps of equity) whose buys wait for the bar after sells. */
let pendingBuys: Map<string, number> | null = null;

function score(symbol: string): number | null {
  const closes = history.get(symbol);
  if (!closes || closes.length < 13) return null;
  const now = closes[closes.length - 1]!;
  const ret6 = now / closes[closes.length - 7]! - 1;
  const ret12 = now / closes[closes.length - 13]! - 1;
  return 0.3 * ret6 + 0.7 * ret12;
}

/** Target weight per symbol in bps of equity (0 = hold none). */
function targetWeights(state: BarsState): Map<string, number> {
  const target = new Map<string, number>();
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    target.set(symbol, 0);
    const s = score(symbol);
    if (s !== null) scored.push({ symbol, score: s });
  }
  if (scored.length === 0) return target;
  const breadth = scored.filter((x) => x.score > 0).length / scored.length;
  const grossBps = 9800 * (0.4 + 0.6 * breadth);
  const chosen = scored
    .filter((x) => x.score > SCORE_THRESHOLD)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, TOP_N);
  if (chosen.length === 0) return target;
  const weight = Math.min(MAX_WEIGHT_BPS, Math.floor(grossBps / chosen.length));
  for (const { symbol } of chosen) target.set(symbol, weight);
  return target;
}

function currentBps(state: BarsState, symbol: string): number {
  if (state.equity === 0n) return 0;
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  if (qty === 0n) return 0;
  return Number((state.value(symbol, qty) * 10000n) / state.equity);
}

function sellOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const want = target.get(symbol) ?? 0;
    const cur = currentBps(state, symbol);
    if (cur - want <= BAND_BPS) continue;
    if (want === 0) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else {
      // Sell the excess fraction of the position.
      const excessQty = (pos.qty * BigInt(cur - want)) / BigInt(cur);
      if (excessQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { symbol } of state.hello.symbols) {
    const want = target.get(symbol) ?? 0;
    if (want === 0 || state.close(symbol) === null) continue;
    const cur = currentBps(state, symbol);
    if (want - cur <= BAND_BPS) continue;
    let notional = (state.equity * BigInt(want - cur)) / 10000n;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional) continue;
    cash -= notional;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) closes.push(Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    const elapsed = state.seq - state.warmupBars;

    if (!started) {
      started = true;
      const haveHistory = [...history.values()].some((c) => c.length >= 13);
      // With warm-up history, rotate into the target almost immediately;
      // without it, wait 12 bars so the 12-bar momentum leg exists.
      nextRebalance = elapsed + (haveHistory ? 1 : REBALANCE_EVERY);
      const target = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) target.set(symbol, STARTER_BPS);
      return buyOrders(state, target);
    }

    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, target);
    }

    if (elapsed < nextRebalance) return [];
    nextRebalance = elapsed + REBALANCE_EVERY;
    const target = targetWeights(state);
    const sells = sellOrders(state, target);
    if (sells.length > 0) {
      pendingBuys = target;
      return sells;
    }
    return buyOrders(state, target);
  },
});
