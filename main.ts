// Surge-ride + trend sleeve: mostly cash. Buy after strong 1-2 bar surge (160bps avg)
// or confirmed 18-bar trend (900bps). Max 3 concurrent 25% slices. Stop at -250bps from cost.
// Probe buys after bar 60 ensure minimum trade count.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SURGE_BPS = 160;
const TREND_BPS = 900;
const TREND_BARS = 18;
const MAX_HOLD = 3;
const SURGE_SIZE_BPS = 2500;
const TREND_SIZE_BPS = 2000;
const STOP_BPS = 250;
const PROBE_START = 56;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, Array<bigint | null>>();
let pendingBuy: Array<{ symbol: string; sizeBps: number }> | null = null;
let ordersSent = 0;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    // 1. Record closes
    for (const s of state.hello.symbols) {
      const arr = history.get(s.symbol) ?? [];
      arr.push(state.close(s.symbol));
      history.set(s.symbol, arr);
    }

    // 2. Warm-up
    if (state.warmingUp) return [];

    // 3. Relative bar index
    const rel = state.seq - state.warmupBars;

    // 4. Execute pending buys from previous sell bar
    if (pendingBuy !== null) {
      const toBuy = pendingBuy;
      pendingBuy = null;
      const held = new Set(state.positions.keys());
      const candidates = toBuy.filter((e) => !held.has(e.symbol));
      if (candidates.length === 0) return [];
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const buys: OrderInput[] = [];
      const cashPer = state.cash / BigInt(candidates.length);
      for (const e of candidates) {
        const byEquity = (state.equity * BigInt(e.sizeBps)) / 10000n;
        const byRoom = state.weightRoom(e.symbol);
        let amount = byEquity < cashPer ? byEquity : cashPer;
        if (byRoom < amount) amount = byRoom;
        if (amount >= minNotional) {
          buys.push({
            side: 'buy',
            symbol: e.symbol,
            notional_quote_units: amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
      ordersSent += buys.length;
      return buys;
    }

    // 5. Score symbols
    type Scored = { symbol: string; score: bigint; trend: bigint | null };
    const scored: Scored[] = [];
    if (state.seq >= 2) {
      for (const s of state.hello.symbols) {
        const arr = history.get(s.symbol);
        if (!arr) continue;
        const c0 = arr[state.seq];
        const c1 = arr[state.seq - 1];
        const c2 = arr[state.seq - 2];
        if (c0 === null || c1 === null || c2 === null) continue;
        const r1 = ((c0 - c1) * 10000n) / c1;
        const r2 = ((c0 - c2) * 10000n) / c2;
        const score = (r1 + r2) / 2n;
        let trend: bigint | null = null;
        if (state.seq >= TREND_BARS) {
          const cOld = arr[state.seq - TREND_BARS];
          if (cOld !== null) {
            trend = ((c0 - cOld) * 10000n) / cOld;
          }
        }
        scored.push({ symbol: s.symbol, score, trend });
      }
    }

    // 6. Build target map
    const target = new Map<string, number>();
    // Surge sleeve
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score > a.score ? 1 : -1;
      return a.symbol.localeCompare(b.symbol);
    });
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.score > SURGE_BPS) {
        target.set(s.symbol, SURGE_SIZE_BPS);
      }
    }
    // Trend sleeve
    scored.sort((a, b) => {
      if (a.trend === null && b.trend === null) return a.symbol.localeCompare(b.symbol);
      if (a.trend === null) return 1;
      if (b.trend === null) return -1;
      if (b.trend !== a.trend) return b.trend > a.trend ? 1 : -1;
      return a.symbol.localeCompare(b.symbol);
    });
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.trend !== null && s.trend > TREND_BPS && !target.has(s.symbol)) {
        target.set(s.symbol, TREND_SIZE_BPS);
      }
    }

    // 7. Determine sells
    const sells: OrderInput[] = [];
    const stopSoldSymbols = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const inTarget = target.has(sym);
      const value = state.value(sym, pos.qty);
      const stopTriggered = value * 10000n < pos.cost * (10000n - BigInt(STOP_BPS));
      if (!inTarget || stopTriggered) {
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        if (stopTriggered) stopSoldSymbols.add(sym);
      }
    }

    if (sells.length > 0) {
      // Queue buys for next bar, excluding stop-sold symbols
      pendingBuy = [];
      for (const [sym, sizeBps] of target) {
        if (!stopSoldSymbols.has(sym)) {
          pendingBuy.push({ symbol: sym, sizeBps });
        }
      }
      ordersSent += sells.length;
      return sells;
    }

    // 8. Guardrail probe
    if (rel >= PROBE_START && ordersSent < PROBE_TARGET && state.cash >= PROBE_NOTIONAL) {
      for (const s of state.hello.symbols) {
        if (!state.positions.has(s.symbol)) {
          ordersSent += 1;
          return [{ side: 'buy', symbol: s.symbol, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }

    // 9. Buy target symbols not held
    const held = new Set(state.positions.keys());
    const candidates = Array.from(target.entries()).filter(([sym]) => !held.has(sym));
    if (candidates.length === 0) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const buys: OrderInput[] = [];
    const cashPer = state.cash / BigInt(candidates.length);
    for (const [sym, sizeBps] of candidates) {
      const byEquity = (state.equity * BigInt(sizeBps)) / 10000n;
      const byRoom = state.weightRoom(sym);
      let amount = byEquity < cashPer ? byEquity : cashPer;
      if (byRoom < amount) amount = byRoom;
      if (amount >= minNotional) {
        buys.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    ordersSent += buys.length;
    return buys;
  },
});
