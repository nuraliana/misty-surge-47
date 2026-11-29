// Variant L — hybrid multi-gear BTC bot (written from scratch).
//
// Gears (one position, shared slot):
//   TREND  — EMA12 > EMA48, rising fast EMA, and multi-horizon momentum
//            (ret10 in [10,60], ret20 >= 15, ret30 >= 30, ret90 >= 25).
//            Size $900. Rides with an 80 bps trailing stop, -60 bps hard
//            stop, 240-bar max hold. While history is < 90 bars the ret90
//            gate is replaced by a ret60 proxy in [30,80] bps (a weaker
//            signal, so those entries take profit at +40 bps).
//   GRIND  — slow steady rise: EMA48 60-bar slope in [10,30] bps and
//            ret60 in [15,60] bps, ret20 <= 18 bps. Size $200. Same
//            trailing-stop exits. Catches slow grinds the trend gate
//            misses, and while it holds the slot it blocks late,
//            top-of-chunk trend entries.
// No bounce / spike gear: both proved to be negative-EV on the dev
// window (they catch falling knives in the crash and post-spike bleed).
//
// Deterministic: no clock, no randomness, no env/file/network. All
// state comes from bars and fills. Erasable TypeScript only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- tunables (bps unless noted; sizes in micro-USDC = 1e-6 USDC) ----
const EMA_FAST = 12;
const EMA_SLOW = 48;
const TREND_WARMUP = 30; // bars of history before trend may fire
const GRIND_WARMUP = 60; // bars of history before grind may fire
const COOLDOWN_BARS = 10; // bars after an exit before any new entry
const MAX_SLIPPAGE_BPS = 400;

const TREND_SIZE = 900_000_000n; // $900
const TREND_RET10_LO = 10;
const TREND_RET10_HI = 60;
const TREND_RET20 = 15;
const TREND_RET30 = 30;
const TREND_RET90 = 25;
const TREND_ALT_RET60_LO = 30; // ret60 proxy while history < 90 bars
const TREND_ALT_RET60_HI = 80;
const TREND_TRAIL_BPS = 80;
const TREND_SL_BPS = 60;
const TREND_MAX_HOLD = 240;
const ALT_TP_BPS = 40; // take profit for proxy-gate (weaker) entries

const GRIND_SIZE = 200_000_000n; // $200
const GRIND_ESSLOPE_LO = 10;
const GRIND_ESSLOPE_HI = 30;
const GRIND_RET60_LO = 15;
const GRIND_RET60_HI = 60;
const GRIND_RET20_HI = 18;
const GRIND_TRAIL_BPS = 80;
const GRIND_SL_BPS = 50;
const GRIND_MAX_HOLD = 240;

const MIN_NOTIONAL = 100_000_000n; // $100, harness minimum

type Gear = 'trend' | 'grind';

interface Active {
  gear: Gear;
  entryIndex: number; // bar index (closes.length - 1) when the buy was decided
  entryFill: number; // fill price (price-scale integer units)
  peakClose: number; // highest close seen since entry
  entryAlt: boolean; // trend entered via the <90-bar ret60 proxy gate
}

const closes: number[] = [];
const emaFast: number[] = [];
const emaSlow: number[] = [];

let active: Active | null = null;
let pending: Active | null = null; // buy decided, fill not yet seen
let lastActive: Active | null = null; // sell decided, awaiting fill result
let cooldownUntil = -1;

function emaUpdate(prev: number | null, close: number, period: number): number {
  if (prev === null) return close;
  const k = 2 / (period + 1);
  return close * k + prev * (1 - k);
}

function retBps(now: number, ago: number): number {
  return (now / ago - 1) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    emaFast.push(emaUpdate(emaFast.length > 0 ? emaFast[emaFast.length - 1] : null, close, EMA_FAST));
    emaSlow.push(emaUpdate(emaSlow.length > 0 ? emaSlow[emaSlow.length - 1] : null, close, EMA_SLOW));
    const i = closes.length - 1; // bar index, 0-based
    const n = closes.length;

    // ---- fold in fills from the previous batch's orders ----
    let buyFillPrice: number | null = null;
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL) continue;
      if (f.side === 'buy' && f.status === 'filled') buyFillPrice = Number(f.price);
      if (f.side === 'buy' && f.status === 'rejected') pending = null;
    }
    const hasPos = state.positions.has(SYMBOL);
    if (hasPos && pending !== null) {
      active = { ...pending, entryFill: buyFillPrice ?? close };
      pending = null;
      lastActive = null;
    } else if (hasPos && active === null && lastActive !== null) {
      // our sell was rejected: restore the position state
      active = lastActive;
      lastActive = null;
    } else if (!hasPos) {
      active = null;
      if (pending === null) lastActive = null;
    }

    if (state.warmingUp) return [];

    // ---- exits ----
    if (active !== null) {
      if (close > active.peakClose) active.peakClose = close;
      const hold = i - active.entryIndex;
      const ret = retBps(close, active.entryFill);
      const peakDd = retBps(active.peakClose, close);
      let sell = false;
      if (active.gear === 'trend') {
        if (active.entryAlt && ret >= ALT_TP_BPS) sell = true;
        else if (peakDd >= TREND_TRAIL_BPS) sell = true;
        else if (ret <= -TREND_SL_BPS) sell = true;
        else if (hold >= TREND_MAX_HOLD) sell = true;
      } else {
        if (peakDd >= GRIND_TRAIL_BPS) sell = true;
        else if (ret <= -GRIND_SL_BPS) sell = true;
        else if (hold >= GRIND_MAX_HOLD) sell = true;
      }
      if (sell) {
        const pos = state.positions.get(SYMBOL);
        if (pos !== undefined && BigInt(pos.qty) > 0n) {
          cooldownUntil = i + COOLDOWN_BARS;
          lastActive = active;
          active = null;
          return [{ side: 'sell', symbol: SYMBOL, qty: BigInt(pos.qty), max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        active = null;
      }
    }

    // ---- entries (only when flat and no buy in flight) ----
    if (active !== null || pending !== null) return [];
    if (i < cooldownUntil) return [];

    const ef = emaFast[i];
    const es = emaSlow[i];
    const slope5 = i >= 5 ? retBps(ef, emaFast[i - 5]) : 0;
    const r10 = i >= 10 ? retBps(close, closes[i - 10]) : -9999;
    const r20 = i >= 20 ? retBps(close, closes[i - 20]) : 0;
    const r30 = i >= 30 ? retBps(close, closes[i - 30]) : 0;
    const r60 = retBps(close, closes[Math.max(0, i - 60)]);
    const r90 = i >= 90 ? retBps(close, closes[i - 90]) : -9999;
    const esSlope60 = i >= 60 ? retBps(es, emaSlow[i - 60]) : -9999;

    const cash = state.cash;
    const room = state.weightRoom(SYMBOL);

    // TREND gear
    const longOk = r90 >= TREND_RET90 || (i < 90 && r60 >= TREND_ALT_RET60_LO && r60 <= TREND_ALT_RET60_HI);
    if (
      i >= TREND_WARMUP &&
      ef > es &&
      slope5 > 0 &&
      r10 >= TREND_RET10_LO &&
      r10 <= TREND_RET10_HI &&
      r20 >= TREND_RET20 &&
      r30 >= TREND_RET30 &&
      longOk &&
      close > es
    ) {
      const size = TREND_SIZE < cash ? TREND_SIZE : cash;
      const spend = size < room ? size : room;
      if (spend >= MIN_NOTIONAL) {
        pending = { gear: 'trend', entryIndex: i, entryFill: close, peakClose: close, entryAlt: r90 < TREND_RET90 };
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // GRIND gear
    if (
      i >= GRIND_WARMUP &&
      ef > es &&
      close > es &&
      esSlope60 >= GRIND_ESSLOPE_LO &&
      esSlope60 <= GRIND_ESSLOPE_HI &&
      r60 >= GRIND_RET60_LO &&
      r60 <= GRIND_RET60_HI &&
      r20 <= GRIND_RET20_HI
    ) {
      const size = GRIND_SIZE < cash ? GRIND_SIZE : cash;
      const spend = size < room ? size : room;
      if (spend >= MIN_NOTIONAL) {
        pending = { gear: 'grind', entryIndex: i, entryFill: close, peakClose: close, entryAlt: false };
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    return [];
  },
});
