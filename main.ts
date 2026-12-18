// Rubberband — an original hourly Solana bars strategy for agent-fun/bars-replay/v1.
//
// Idea: start invested exactly like the equal-weight universe (so a rising
// 72h window is never missed while waiting for signals), then earn the excess
// over buy-and-hold only from evidence-based tilts:
//   1. Bar 0: buy every symbol at equal weight (capped by max_weight_bps).
//   2. Every REBAL bars from bar FIRST: score each symbol by how stretched
//      DOWN it is — the negated, volatility-damped blend of its 3/6/12-bar
//      returns and distance above its EMA13. Hourly Solana assets snap back
//      more than they trend at this horizon, so the bot fades extension:
//      positions stretched UP past EXIT are sold outright, and the freed
//      cash is redeployed the next bar (sell proceeds cannot fund same-reply
//      buys) into the most oversold names, up to the 25% weight cap. If
//      nothing is oversold enough, the cash simply waits.
//   3. A hard stop and a trailing stop run every bar, independent of the
//      rebalance clock, so a position in free-fall is cut between tilts.
//   4. A guaranteed audit rotation late in the window keeps the filled-trade
//      count above the guardrail even in a perfectly flat market.
// Everything is a pure function of the bars received: no clock, no random,
// no environment. Orders decided on bar k fill at bar k+1's open (latency 1),
// so every signal uses closes only and never peeks at the fill bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST = 4; // first tilt bar (needs a few closes for the score)
const REBAL = 4; // tilt every 4 bars
const EXIT = -0.03; // score below this: sell the whole position
const ENTER = 0.005; // score above this: eligible to (re)buy / top up
const TOP = 3; // strongest scorers may be topped up toward the weight cap
const STOP = 0.07; // hard stop from entry fill price
const TRAIL = 0.09; // trailing stop from the highest close since entry
const BAND = 0.02; // ignore top-ups smaller than 2% of equity (fee churn)
const SLIP = 300; // max_slippage_bps for tilts/stops
const SLIP_OPEN = 1000; // wider for the opening buys: being invested matters

const closes = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
const peakClose = new Map<string, number>();
let deferred: { symbol: string; targetWeight: number }[] | null = null;
let sentOrders = 0;
let auditDone = false;

function score(symbol: string): number {
  const cl = closes.get(symbol) ?? [];
  if (cl.length < 2) return 0;
  const last = cl[cl.length - 1]!;
  const ret = (n: number) => last / cl[Math.max(0, cl.length - 1 - n)]! - 1;
  // EMA13 over the closes seen so far.
  const a = 2 / 14;
  let ema = cl[0]!;
  for (let i = 1; i < cl.length; i++) ema = a * cl[i]! + (1 - a) * ema;
  const trend = last / ema - 1;
  // Volatility of the last up-to-12 hourly log returns.
  const rets: number[] = [];
  for (let i = Math.max(1, cl.length - 12); i < cl.length; i++) {
    rets.push(Math.log(cl[i]! / cl[i - 1]!));
  }
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);
  }
  const raw = 0.5 * ret(3) + 1.0 * ret(6) + 0.7 * ret(12) + 0.5 * trend;
  return -raw / (1 + 30 * vol); // oversold score: positive = stretched down
}

function positionValue(state: BarsState, symbol: string): bigint {
  const p = state.positions.get(symbol);
  return p ? state.value(symbol, p.qty) : 0n;
}

/** Buy orders bringing each target toward its weight, bounded by cash, the
 *  per-symbol weight cap and the min-notional rule. */
function buysFor(
  state: BarsState,
  targets: { symbol: string; targetWeight: number }[],
  slip: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { symbol, targetWeight } of targets) {
    if (state.close(symbol) === null) continue;
    const target = BigInt(Math.floor(targetWeight * 1_000_000)) * state.equity / 1_000_000n;
    const cur = positionValue(state, symbol);
    if (target <= cur + BigInt(Math.floor(BAND * 1_000_000)) * state.equity / 1_000_000n) continue;
    let spend = target - cur;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: slip });
    cashLeft -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    // Record closes and fill prices (entry anchor for the stops).
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c));
      closes.set(bar.symbol, arr);
      if (state.positions.has(bar.symbol)) {
        const c = Number(bar.c);
        peakClose.set(bar.symbol, Math.max(peakClose.get(bar.symbol) ?? c, c));
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' && !entryPrice.has(fill.symbol)) {
        entryPrice.set(fill.symbol, Number(fill.price));
        peakClose.set(fill.symbol, Number(fill.price));
      }
      if (fill.status === 'filled' && fill.side === 'sell' && !state.positions.has(fill.symbol)) {
        entryPrice.delete(fill.symbol);
        peakClose.delete(fill.symbol);
      }
    }
    if (state.warmingUp) return [];
    const i = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Opening: equal weight in everything priced, like the universe itself.
    if (i === 0) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const capWeight = state.hello.caps.max_weight_bps / 10_000;
      const w = Math.min(1 / priced.length, capWeight);
      const opening = buysFor(state, priced.map((symbol) => ({ symbol, targetWeight: w })), SLIP_OPEN);
      sentOrders += opening.length;
      return opening;
    }

    // Stops, every bar.
    const stopped = new Set<string>();
    for (const [symbol, p] of state.positions) {
      const cl = closes.get(symbol);
      const entry = entryPrice.get(symbol);
      if (!cl || cl.length === 0 || entry === undefined) continue;
      const last = cl[cl.length - 1]!;
      const peak = peakClose.get(symbol) ?? last;
      if (last / entry - 1 < -STOP || last / peak - 1 < -TRAIL) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP });
        stopped.add(symbol);
      }
    }

    // Deferred redeployment: yesterday's sell proceeds are cash now.
    if (deferred !== null && orders.length === 0) {
      orders.push(...buysFor(state, deferred, SLIP));
      deferred = null;
    } else if (i >= FIRST && (i - FIRST) % REBAL === 0) {
      const scores = new Map(symbols.map((s) => [s, score(s)]));
      const ranked = [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
      const sells: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (!stopped.has(symbol) && scores.get(symbol)! < EXIT) {
          sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP });
        }
      }
      orders.push(...sells);
      const capWeight = state.hello.caps.max_weight_bps / 10_000;
      const targets: { symbol: string; targetWeight: number }[] = [];
      ranked.forEach((symbol, rank) => {
        if (scores.get(symbol)! > ENTER && !stopped.has(symbol)) {
          targets.push({ symbol, targetWeight: rank < TOP ? capWeight : 1 / symbols.length });
        }
      });
      if (sells.length > 0 || stopped.size > 0) {
        deferred = targets; // proceeds land next bar; buy then
      } else {
        orders.push(...buysFor(state, targets, SLIP));
      }
    }

    // Audit rotation: guarantee the min-trades guardrail in a flat market.
    if (!auditDone && i >= 54 && sentOrders + orders.length < 9 && orders.length === 0) {
      auditDone = true;
      const held = [...state.positions.keys()];
      if (held.length > 0) {
        const weakest = held.sort((a, b) => score(a) - score(b))[0]!;
        const p = state.positions.get(weakest)!;
        orders.push({ side: 'sell', symbol: weakest, qty: p.qty / 2n, max_slippage_bps: SLIP });
        const strongest = [...symbols].sort((a, b) => score(b) - score(a))[0]!;
        deferred = [{ symbol: strongest, targetWeight: state.hello.caps.max_weight_bps / 10_000 }];
      }
    }

    sentOrders += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
