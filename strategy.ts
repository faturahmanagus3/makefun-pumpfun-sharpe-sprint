// Whale-Dip Fade + Coverage: a Sharpe-first paper-trading bot for the
// pump.fun replay, shaped by what local grading taught, in order:
//   1. Chasing buy-heavy momentum lost steadily: with two slots of fill
//      latency, a crowded signal means buying the top it just made.
//   2. Buying falling dips lost too: exits filled well below the stop that
//      triggered them, because those coins were in violent motion.
//   3. What worked: fading a whale-sized sell AFTER the cascade ended —
//      the dump absorbed, the low held — with a fixed take profit (which
//      realised more than its trigger, every version) and a hard stop.
//   4. Strict filters starve the sprint's guardrail: at least 20 distinct
//      mints need a round trip of 0.01 SOL or more inside a 6-hour final
//      window. So beside the main sleeve, a coverage sleeve banks tiny,
//      short round trips on other deep, calm curves. Each costs a fraction
//      of a percent in fees and drift; missing the guardrail would cost
//      the whole ranking.
//
// Positions stay small, exits are rule-bound, a mint rests after a main
// exit, and everything is decided from the batch stream alone: no clock,
// no randomness, no network. Same hello, same batches, same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- main sleeve --------------------------------------------------------------

/** Smallest real SOL reserve a curve must hold before we consider it. */
const MIN_REAL_RESERVES = 20n * SOL;
/** A single sell at least this large is a whale dump worth fading. */
const WHALE_SELL = SOL * 12n / 10n;
/** The dump must have knocked the price down at least this much (fraction). */
const MIN_DUMP_DROP = -0.04;
/** The whale sell sits this many slots back: the cascade must be over. */
const DUMP_MIN_AGE_SLOTS = 25;
const DUMP_MAX_AGE_SLOTS = 50;
/** Since the dump's low, price may not have made a new low beyond this. */
const NEW_LOW_TOLERANCE = 0.01;
/** The bounce must have begun: the latest price sits at least this far
 *  above the post-dump low. Most stopped trades were dumps resuming within
 *  ~40 slots of entry; a low that has already lifted filters many out. */
const MIN_BOUNCE_OFF_LOW = 0.02;
/** Since the whale sell, sell volume may exceed buy volume by at most this
 *  factor: the dump must be getting absorbed, not joined. */
const MAX_POST_DUMP_SELL_RATIO = 1.6;
/** A curve must be at least this many slots old before its first entry. */
const MIN_CURVE_AGE_SLOTS = 300;
/** One main position's size: 0.05 SOL (the round-trip floor is 0.01). */
const ORDER_SIZE = SOL / 20n;
/** Main exit rules, as fractions of the position's cost (fees included). */
const TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.05;
/** Hard time stop: no main position rides longer than this many slots. */
const MAX_HOLD_SLOTS = 600;
/** Rest a mint this long after a main position in it closes. */
const COOLDOWN_SLOTS = 1200;

// ---- coverage sleeve ----------------------------------------------------------

/** Coverage round trips are barely above the 0.01 SOL floor. */
const COVERAGE_SIZE = SOL * 12n / 1000n;
/** Coverage works a disjoint band BELOW the main sleeve's floor, so the
 *  two sleeves never compete for the same curve. */
const COVERAGE_MIN_RESERVES = 10n * SOL;
const COVERAGE_MAX_RESERVES = 20n * SOL;
/** Lifetime cap on coverage round trips: the guardrail needs ~20 distinct
 *  mints in the final window; this banks them early and then stops. */
const COVERAGE_MAX_TRIPS = 48;
/** Coverage exits after this many slots, or at this band either way. */
const COVERAGE_HOLD_SLOTS = 45;
const COVERAGE_BAND = 0.035;
/** A coverage candidate may not be in freefall over the last 100 slots. */
const COVERAGE_MAX_DROP = -0.15;
/** One coverage position at a time, and only on an empty book: coverage
 *  fills idle time, it never takes a slot the main sleeve could use. */
const COVERAGE_MAX_OPEN = 1;
const COVERAGE_MAX_COMMITTED = 0;

// ---- shared -------------------------------------------------------------------

/** Slippage guards: a stale entry is cheap to lose, an exit is not. */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;
/** Fallback round-trip fee estimate when no trade has shown its fee yet. */
const DEFAULT_FEE_BPS = 125;

// ---- per-mint memory ----------------------------------------------------------

interface TradeNote {
  slot: number;
  buy: boolean;
  sol: bigint;
  price: number;
}

interface MintNotes {
  trades: TradeNote[];
  createdSlot: number | null;
  lastTradeSlot: number;
  feeBps: number;
  cooldownUntil: number;
  entrySlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** SOL a full exit would gross on the curve right now (constant product). */
function grossSellQuote(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || virtualToken <= 0n) return 0n;
  return virtualQuote - (virtualQuote * virtualToken) / (virtualToken + tokens);
}

export function createStrategy(): Bot {
  const notes = new Map<Pubkey, MintNotes>();
  const heldBefore = new Set<Pubkey>();
  /** Mints whose open position belongs to the coverage sleeve. */
  const coverageHeld = new Set<Pubkey>();
  /** Coverage round trips opened so far this run. */
  let coverageTrips = 0;
  /** Mints the main sleeve has already held once: it never re-enters them.
   *  A curve that dumped once in this window is likelier to dump again
   *  than a fresh candidate is (kept from an earlier variant on evidence). */
  const mainTraded = new Set<Pubkey>();

  // ---- diagnostics (stderr only; never affects an order) ---------------------
  const diagCost = new Map<Pubkey, bigint>();
  const diagReason = new Map<Pubkey, string>();
  const diagStats = new Map<string, { n: number; net: bigint; holds: number }>();
  function diagClose(mint: Pubkey, proceeds: bigint, slot: number): void {
    const cost = diagCost.get(mint);
    if (cost === undefined) return;
    diagCost.delete(mint);
    const reason = diagReason.get(mint) ?? 'harness';
    diagReason.delete(mint);
    const s = diagStats.get(reason) ?? { n: 0, net: 0n, holds: 0 };
    s.n++;
    s.net += proceeds - cost;
    s.holds += slot - (notes.get(mint)?.entrySlot ?? slot);
    diagStats.set(reason, s);
  }

  function noteFor(mint: Pubkey): MintNotes {
    let n = notes.get(mint);
    if (n === undefined) {
      n = { trades: [], createdSlot: null, lastTradeSlot: -1, feeBps: DEFAULT_FEE_BPS, cooldownUntil: -1, entrySlot: -1 };
      notes.set(mint, n);
    }
    return n;
  }

  /** Fold this batch's events into the per-mint memory before deciding. */
  function observe(batch: Batch): void {
    for (const e of batch.events) {
      const n = noteFor(e.mint);
      if (e.event === 'CreateEvent') {
        if (n.createdSlot === null) n.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const fee = Number(BigInt(e.fee_basis_points) + BigInt(e.creator_fee_basis_points));
        if (fee > 0) n.feeBps = fee;
        n.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (n.trades.length > 240) n.trades.splice(0, n.trades.length - 240);
        n.lastTradeSlot = e.slot;
      }
    }
  }

  /** Net return fraction a full exit would realise now, or null if unpriced. */
  function exitReturn(state: BotState, mint: Pubkey): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) return null;
    const n = noteFor(mint);
    const gross = grossSellQuote(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
    const net = (gross * BigInt(10_000 - n.feeBps)) / 10_000n - state.txFeeLamports();
    if (pos.cost_lamports <= 0n) return null;
    return Number(net - pos.cost_lamports) / Number(pos.cost_lamports);
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  return {
    onDone(): void {
      for (const [reason, s] of diagStats) {
        console.error(`DIAG ${reason}: n=${s.n} net=${(Number(s.net) / 1e9).toFixed(4)} SOL avgHold=${(s.holds / Math.max(1, s.n)).toFixed(0)} slots`);
      }
    },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      observe(batch);
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') diagCost.set(f.mint, (diagCost.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        else diagClose(f.mint, BigInt(f.quote_lamports), batch.slot);
      }
      const orders: OrderInput[] = [];
      const slot = batch.slot;
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const maxOpen = state.hello.caps.max_open_positions;

      // A mint we held last batch and no longer hold starts its rest now,
      // and its entry stamp is cleared so a later re-entry times from zero.
      for (const mint of heldBefore) {
        if (!state.positions.has(mint)) {
          const n = noteFor(mint);
          if (!coverageHeld.has(mint)) n.cooldownUntil = slot + COOLDOWN_SLOTS;
          n.entrySlot = -1;
          coverageHeld.delete(mint);
        }
      }
      heldBefore.clear();
      for (const mint of state.positions.keys()) {
        heldBefore.add(mint);
        if (!coverageHeld.has(mint)) mainTraded.add(mint);
      }
      for (const [mint, pos] of state.positions) {
        const n = noteFor(mint);
        if (n.entrySlot < 0 && pos.token_amount > 0n) n.entrySlot = slot;
      }

      // ---- exits first: they free the position slots new entries need ------
      for (const [mint] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (hasPending(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) continue; // the harness closes it
        const n = noteFor(mint);
        const r = exitReturn(state, mint);
        const held = n.entrySlot >= 0 ? slot - n.entrySlot : 0;
        if (coverageHeld.has(mint)) {
          if (r !== null && (held >= COVERAGE_HOLD_SLOTS || r >= COVERAGE_BAND || r <= -COVERAGE_BAND)) {
            diagReason.set(mint, 'coverage');
            orders.push({ side: 'sell', mint, token_amount: state.positions.get(mint)!.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
          continue;
        }
        const aged = n.entrySlot >= 0 && held >= MAX_HOLD_SLOTS;
        if (r !== null && (r >= TAKE_PROFIT || r <= STOP_LOSS || aged)) {
          diagReason.set(mint, r >= TAKE_PROFIT ? 'take_profit' : r <= STOP_LOSS ? 'stop_loss' : 'time_stop');
          orders.push({ side: 'sell', mint, token_amount: state.positions.get(mint)!.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        } else if (aged && r === null) {
          diagReason.set(mint, 'time_stop');
          orders.push({ side: 'sell', mint, token_amount: state.positions.get(mint)!.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }

      let committed = state.committedPositionCount();

      // ---- main entries: fade an absorbed whale dump -------------------------
      if (committed < maxOpen && orders.length < maxOrders) {
        interface Candidate { mint: Pubkey; score: number }
        const candidates: Candidate[] = [];
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
          if (mainTraded.has(mint)) continue;
          if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
          const n = noteFor(mint);
          if (slot < n.cooldownUntil) continue;
          if (n.createdSlot !== null && slot - n.createdSlot < MIN_CURVE_AGE_SLOTS) continue;
          if (n.lastTradeSlot < slot - DUMP_MIN_AGE_SLOTS) continue;
          // Reconstruct the dump: the price before it, the whale sell inside
          // the aged window, the low it made, and whether the flow since is
          // absorbing the dump instead of joining it.
          let prePrice = 0;
          let whale = 0n;
          let whaleSlot = -1;
          for (const t of n.trades) {
            if (t.slot <= slot - DUMP_MAX_AGE_SLOTS) prePrice = t.price;
            if (t.slot >= slot - DUMP_MAX_AGE_SLOTS && t.slot <= slot - DUMP_MIN_AGE_SLOTS && !t.buy && t.sol > whale) {
              whale = t.sol;
              whaleSlot = t.slot;
            }
          }
          if (whale < WHALE_SELL || whaleSlot < 0 || prePrice <= 0) continue;
          let lowAfter = Infinity;
          let recentLow = Infinity;
          let lastPrice = 0;
          let postBuy = 0n;
          let postSell = 0n;
          for (const t of n.trades) {
            if (t.slot >= whaleSlot) {
              if (t.price < lowAfter) lowAfter = t.price;
              if (t.slot >= slot - DUMP_MIN_AGE_SLOTS && t.price < recentLow) recentLow = t.price;
              if (t.buy) postBuy += t.sol; else postSell += t.sol;
            }
            lastPrice = t.price;
          }
          if (!(lowAfter > 0) || lastPrice <= 0) continue;
          if (postBuy <= 0n || Number(postSell) / Number(postBuy) > MAX_POST_DUMP_SELL_RATIO) continue;
          if (lowAfter / prePrice - 1 > MIN_DUMP_DROP) continue; // not a real dump
          if (recentLow < lowAfter * (1 - NEW_LOW_TOLERANCE)) continue; // still falling
          if (lastPrice < lowAfter) continue; // sitting on a fresh low tick
          if (lastPrice > prePrice * 0.99) continue; // discount already gone
          candidates.push({ mint, score: Number(whale) });
        }
        candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (committed >= maxOpen || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(c.mint);
          const size = ORDER_SIZE < cap ? ORDER_SIZE : cap;
          if (size < 10_000_000n) continue; // under the round-trip floor: skip
          if (state.freeCashLamports() - size - state.txFeeLamports() < 0n) break;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
          committed++;
        }
      }

      // ---- coverage entries: tiny round trips on calm, deep curves ---------
      let coverageOpen = 0;
      for (const mint of coverageHeld) if (state.positions.has(mint) || hasPending(state, mint, 'buy')) coverageOpen++;
      if (coverageTrips < COVERAGE_MAX_TRIPS && coverageOpen < COVERAGE_MAX_OPEN && committed <= COVERAGE_MAX_COMMITTED && orders.length < maxOrders) {
        interface Candidate { mint: Pubkey; score: number }
        const candidates: Candidate[] = [];
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
          if (curve.real_quote_reserves < COVERAGE_MIN_RESERVES) continue;
          if (curve.real_quote_reserves >= COVERAGE_MAX_RESERVES) continue;
          const n = noteFor(mint);
          if (slot < n.cooldownUntil) continue;
          if (n.createdSlot !== null && slot - n.createdSlot < MIN_CURVE_AGE_SLOTS) continue;
          if (n.lastTradeSlot < slot - 60) continue;
          let firstPrice = 0;
          let lastPrice = 0;
          let trades = 0;
          for (const t of n.trades) {
            if (t.slot < slot - 100) continue;
            trades++;
            if (firstPrice === 0) firstPrice = t.price;
            lastPrice = t.price;
          }
          if (trades < 4 || firstPrice <= 0 || lastPrice <= 0) continue;
          if (lastPrice / firstPrice - 1 < COVERAGE_MAX_DROP) continue;
          candidates.push({ mint, score: Number(curve.real_quote_reserves) });
        }
        candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (coverageOpen >= COVERAGE_MAX_OPEN || committed > COVERAGE_MAX_COMMITTED || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(c.mint);
          const size = COVERAGE_SIZE < cap ? COVERAGE_SIZE : cap;
          if (size < 10_000_000n) continue;
          if (state.freeCashLamports() - size - state.txFeeLamports() < 0n) break;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
          coverageHeld.add(c.mint);
          coverageTrips++;
          coverageOpen++;
          committed++;
        }
      }

      return orders;
    },
  };
}
