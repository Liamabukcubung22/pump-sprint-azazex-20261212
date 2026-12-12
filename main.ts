// Snap-back dip-buy bot for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea (bearish regime, decided before submit from news + Fear & Greed at
// Extreme Fear 5-7/100, SOL ~$57, BTC ~$46.9k, Fed hawkish): NO momentum
// longs. Only buy a sharp dump after it stops falling and bounces with fresh
// buy flow, then exit fast. Every decision is price-only, from the hello
// config and the batch stream (orders per slot, no clock, no randomness,
// no network) so two runs produce the same action log.
//
// Per coin, tracked from its first sighting:
//   watch  -> dipped: peak ran >= +40% over first-seen price, then price fell
//             >= -30% from the peak within 25 slots (a fast dump, not a bleed)
//   dipped -> armed:  price bounced >= +8% off the dip low within 120 slots
//             AND at least one buy trade printed after the low (fresh buy flow)
//             AND the bounce held (price >= low*1.05) for 5 slots, so a
//             dead-cat bounce mid-freefall does not trigger a buy
//   armed  -> buy 0.2 SOL once, then manage the position:
//             TP +6%, SL -6% (symmetric), trailing 5% (armed at +5%), max hold 45 slots.
// One position per coin, no re-entry. Late in the window, if fewer than 20
// coins were bought, small 0.01 SOL probe buys keep the round-trip guardrail
// alive (max 30 probes).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState } from './vendor/makefun-bot.ts';

const SCALE = 1_000_000_000_000n; // price = quote/token reserves, scaled by 1e12
const SIZE = (LAMPORTS_PER_SOL * 2n) / 10n; // 0.2 SOL per ticket
const PROBE_SIZE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL probe ticket
const SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10000; // exits must fill even in a crash: a bad fill beats holding to zero

const RUNUP_NUM = 140n; // peak >= first-seen price * 1.40
const DIP_NUM = 70n; // dip <= peak * 0.70
const DUMP_MAX_SLOTS = 25;
const BOUNCE_NUM = 108n; // bounce >= dip low * 1.08
const BOUNCE_MAX_SLOTS = 120;
const BOUNCE_HOLD_SLOTS = 5; // bounce must hold (price >= low*1.05) for 5 slots: skip dead-cat bounces mid-freefall
const TP_NUM = 106n; // take profit +6%
const SL_NUM = 94n; // stop loss -6% (symmetric with TP)
const TRAIL_ARM_NUM = 105n; // trailing arms at +5%
const TRAIL_NUM = 95n; // trailing stop 5% below peak value
const MAX_HOLD_SLOTS = 45;
const PROBE_AFTER_SLOTS = 30000;
const PROBE_MAX = 30;
const TARGET_COINS = 20;

type Phase = 'watch' | 'dipped' | 'armed' | 'buy-pending' | 'bought' | 'done';

interface Coin {
  mint: string;
  firstPrice: bigint;
  firstSlot: number;
  peak: bigint;
  peakSlot: number;
  low: bigint;
  lowSlot: number;
  phase: Phase;
  lastBuyTradeSlot: number;
  bounceSlot: number; // first slot the +8% bounce confirmed (-1 = not yet)
  buySlot: number;
  buyCost: bigint;
  buyTokens: bigint;
  peakValue: bigint;
  trailArmed: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let boughtCoins = 0;
let probesUsed = 0;
let roundTrips = 0;
let wins = 0;
let losses = 0;

function priceOf(state: BotState, mint: string): bigint {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0n;
  return (c.virtual_quote_reserves * SCALE) / c.virtual_token_reserves;
}

function positionValueLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

function getCoin(state: BotState, mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (coin) return coin;
  const p = priceOf(state, mint);
  coin = {
    mint,
    firstPrice: p,
    firstSlot: slot,
    peak: p,
    peakSlot: slot,
    low: p,
    lowSlot: slot,
    phase: 'watch',
    lastBuyTradeSlot: -1,
    bounceSlot: -1,
    buySlot: -1,
    buyCost: 0n,
    buyTokens: 0n,
    peakValue: 0n,
    trailArmed: false,
  };
  coins.set(mint, coin);
  return coin;
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital=${state.hello.capital.lamports} maxOpen=${state.hello.caps.max_open_positions} ` +
        `maxOrdersPerBatch=${state.hello.caps.max_orders_per_batch} latency=${state.hello.latency_slots} slots`,
    );
  },

  onBatch(state, batch: Batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const out: { side: 'buy' | 'sell'; mint: string; quote_lamports?: bigint; token_amount?: bigint; max_slippage_bps: number }[] = [];

    // 1. Fold fills into coin phases (buy filled / rejected, sell filled,
    //    harness closes whose client_id starts with '_').
    for (const fill of batch.fills) {
      const coin = coins.get(fill.mint);
      if (!coin) continue;
      if (fill.client_id.startsWith('_')) {
        // Harness close (_complete_, _flatten_, _writeoff_): position is gone.
        if (coin.phase === 'bought') {
          roundTrips++;
          if (BigInt(fill.quote_lamports) >= coin.buyCost) wins++;
          else losses++;
        }
        coin.phase = 'done';
        continue;
      }
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          coin.phase = 'bought';
          coin.buySlot = fill.slot;
          coin.buyCost = BigInt(fill.quote_lamports);
          coin.buyTokens = BigInt(fill.token_amount);
          coin.peakValue = coin.buyCost;
          coin.trailArmed = false;
          boughtCoins++;
        } else {
          // rejected / failed: do not chase this coin again.
          coin.phase = 'done';
        }
      } else if (fill.side === 'sell') {
        if (fill.status === 'filled') {
          roundTrips++;
          if (BigInt(fill.quote_lamports) >= coin.buyCost) wins++;
          else losses++;
          coin.phase = 'done';
        }
        // Rejected / failed sell: keep phase 'bought' so the exit retries
        // next batch (a duplicate sell in flight, or a crash that outran
        // the slippage cap) instead of stranding the position.
      }
    }

    // 2. Track fresh buy flow from this batch's trade events.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && e.is_buy) {
        const coin = getCoin(state, e.mint, batch.slot);
        coin.lastBuyTradeSlot = batch.slot;
      } else if (e.event === 'CreateEvent') {
        getCoin(state, e.mint, batch.slot);
      } else if (e.event === 'TradeEvent') {
        getCoin(state, e.mint, batch.slot);
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const push = (o: (typeof out)[number]): boolean => {
      if (out.length >= maxOrders) return false;
      out.push(o);
      return true;
    };

    // 3. Manage open positions: exits first so a slot never buys and sells
    //    the same coin in one batch. Never send a second sell while one is
    //    already pending for the mint (the first commits the tokens; a
    //    duplicate is rejected insufficient_tokens).
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      if (!coin || coin.phase !== 'bought') continue;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = positionValueLamports(state, mint, holding.token_amount);
      const cost = coin.buyCost;
      if (cost === 0n) continue;
      if (value > coin.peakValue) coin.peakValue = value;
      if (!coin.trailArmed && value * 100n >= cost * TRAIL_ARM_NUM) coin.trailArmed = true;
      const trailHit = coin.trailArmed && value * 100n <= coin.peakValue * TRAIL_NUM;
      const tpHit = value * 100n >= cost * TP_NUM;
      const slHit = value * 100n <= cost * SL_NUM;
      const agedOut = batch.slot - coin.buySlot >= MAX_HOLD_SLOTS;
      if (tpHit || slHit || trailHit || agedOut) {
        push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // 4. Update dip/bounce tracking and decide buys.
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    const lateWindow = batch.slot - firstSlot > PROBE_AFTER_SLOTS;
    const allowProbe = lateWindow && boughtCoins < TARGET_COINS && probesUsed < PROBE_MAX;
    // Orders sent in THIS batch are not in state.pending yet: count them
    // locally or one batch could breach max_open_positions / overspend cash.
    const buysThisBatch = new Set<string>();
    let spentThisBatch = 0n;

    for (const [mint, coin] of coins) {
      if (coin.phase !== 'watch' && coin.phase !== 'dipped' && coin.phase !== 'armed') continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(state, mint);
      if (price === 0n) continue;

      // Peak / low tracking.
      if (price > coin.peak) {
        coin.peak = price;
        coin.peakSlot = batch.slot;
        coin.low = price;
        coin.lowSlot = batch.slot;
        coin.bounceSlot = -1;
        if (coin.phase === 'dipped' || coin.phase === 'armed') coin.phase = 'watch';
      } else if (price < coin.low) {
        coin.low = price;
        coin.lowSlot = batch.slot;
        coin.bounceSlot = -1;
      }

      if (coin.phase === 'watch') {
        // Fast dump off a real run-up?
        const ranUp = coin.peak * 100n >= coin.firstPrice * RUNUP_NUM;
        const dumped = price * 100n <= coin.peak * DIP_NUM;
        const fast = batch.slot - coin.peakSlot <= DUMP_MAX_SLOTS;
        if (ranUp && dumped && fast) coin.phase = 'dipped';
      } else if (coin.phase === 'dipped') {
        const bounced = price * 100n >= coin.low * BOUNCE_NUM;
        const freshFlow = coin.lastBuyTradeSlot > coin.lowSlot;
        const inWindow = batch.slot - coin.lowSlot <= BOUNCE_MAX_SLOTS;
        if (bounced && freshFlow && inWindow) {
          if (coin.bounceSlot < 0) coin.bounceSlot = batch.slot;
          const held = batch.slot - coin.bounceSlot >= BOUNCE_HOLD_SLOTS;
          const stillUp = price * 100n >= coin.low * 105n;
          if (held && stillUp) coin.phase = 'armed';
        } else {
          coin.bounceSlot = -1; // bounce faded: re-confirm from scratch
        }
      }

      if (coin.phase !== 'armed') continue;
      if (pendingBuy.has(mint) || state.positions.has(mint)) continue;
      if (state.committedPositionCount() + buysThisBatch.size >= state.hello.caps.max_open_positions) continue;

      const isProbe = boughtCoins < TARGET_COINS && allowProbe;
      const size = isProbe ? PROBE_SIZE : SIZE;
      if (state.maxBuyLamports(mint) < size) continue;
      const txFee = state.txFeeLamports();
      if (state.freeCashLamports() - spentThisBatch < size + txFee * 2n) continue;

      if (push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS })) {
        coin.phase = 'buy-pending';
        buysThisBatch.add(mint);
        spentThisBatch += size;
        if (isProbe) probesUsed++;
      }
    }

    return out;
  },

  onDone(state) {
    console.error(
      `done: cash=${state.cash} boughtCoins=${boughtCoins} roundTrips=${roundTrips} ` +
        `wins=${wins} losses=${losses} probes=${probesUsed}`,
    );
  },
});
