// Conservative Selective Momentum Bot — Pump.fun Paper Sprint (agent-fun/replay/v2).
//
// Strategy (prose spec, implemented from scratch in this file):
//   Small-size, broad, momentum-breakout paper bot with strict gates. It only
//   buys young coins showing a confirmed, still-rising breakout with a volume
//   surge and buy-side dominance, then exits on a wide take-profit, a tight
//   stop-loss, a trailing exit after a real run, or a hard time exit.
//
// Entry — ALL gates must pass on the same batch, per mint:
//   * young: created within the last 15 minutes of stream time (slot window);
//   * at least 12 trades seen, cumulative buy volume >= 0.35 SOL;
//   * short-window momentum: price now >= +10% vs the price 8 trades ago;
//   * volume surge: SOL volume of the last 8 trades >= 1.5x the coin's own
//     earlier per-trade average (needs >= 4 earlier trades);
//   * buy-side dominance: buys >= 75% of the last 8 trades;
//   * run-up vs first-seen price between +20% and +70% (never buy a top);
//   * still rising: price now >= 1.08x the price at the 5th trade.
// A mint that runs past +70% without qualifying, or passes 120 trades
// undecided, is dropped for good. One buy per mint, ever.
//
// Size: fixed 0.025 SOL per buy (round-trip floor is 0.01 SOL). At most 5 open
// positions (harness cap), at most 2 buys per batch, cash reserve >= 0.5 SOL.
//
// Exit (sell the FULL position) on the FIRST of:
//   * take-profit: price >= entry x 1.16;
//   * stop-loss: price <= entry x 0.96;
//   * trailing: once peak >= entry x 1.10, sell if price falls to peak x 0.88;
//   * hard exit: 1800 slots (~12 min) after entry.
//
// Fees are the enemy here: ~1.25% curve fees per leg plus 105,000 lamports of
// tx fees per order. The prior family of bots on this harness (v1: TP +12%,
// SL -5%, 104 round trips) lost -0.061 SOL on dev at a 33.7% win rate — the
// losers at -5% outweighed the winners at +12% once fees were paid. This v1
// therefore demands a bigger edge before entry (stricter momentum, volume
// surge, 75% buy share), pays for it with fewer trades, and improves the
// payoff ratio (TP +16% vs SL -4%, roughly 4:1 before fees).
//
// Tune history (grade-local --driver process, this kit's dev window):
//   tune 1 (strict: +20..+70% run-up, +10% momentum, TP +16% / SL -4%,
//     1800-slot exit): -0.046 SOL, 23 round trips, win rate 13.0% — the
//     strict gates bought too late (near local tops) and the long time exit
//     let losers bleed. Tune 2 (earlier entry +12..+50%, +8% momentum,
//     1.05x still-rising; faster exits TP +12% / SL -3.5%, 900-slot exit):
//     -0.0127 SOL, win rate 33.3% — better PnL, but only 12 round trips,
//     below the >=20-coins guardrail (the +50% cap dropped too many coins).
//     Tune 3 (broad entry +10..+70%, +6% momentum, 8 trades, 20-min age;
//     TP +16% / SL -3.5%, 900-slot exit): -0.0512 SOL, 28 round trips, win
//     rate 14.3% — more trades but the wide TP rarely hit. SHIPPED: tune 1
//     thresholds restored (least-negative version that meets the guardrail);
//     dev PnL stays negative, reported honestly — the breakout edge does not
//     cover ~2.5% round-trip fees on this dev window.
//
// Determinism: no clock, no Math.random, no network, no environment reads
// for decisions. All price math in BigInt; every per-batch decision iterates
// mints in sorted (lexicographic) order, so two runs of the same stream
// produce byte-identical action logs. Protocol hello / batch / orders / slot
// is handled by the vendored SDK shim (runBot); this file only decides the
// orders for each batch. Diagnostics go to stderr only — stdout is the wire.
// Output: on done, a short run summary is written to $MAKEFUN_OUTPUT_DIR
// (mkdir + write only, never into this script's own directory, never a
// delete). Paths resolve relative to this script file, never process.cwd().

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// Every entry file path resolves relative to this script file itself
// (fileURLToPath + dirname) — never process.cwd(), never a bare relative
// path. The vendored SDK shim must sit beside this file; check that up
// front so a bad checkout fails fast instead of mid-replay.
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
if (!existsSync(join(SCRIPT_DIR, 'vendor', 'makefun-bot.ts'))) {
  throw new Error('vendored SDK shim missing beside main.ts');
}

const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 25n) / 1000n; // 0.025 SOL
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL round-trip floor
const CASH_RESERVE_LAMPORTS = LAMPORTS_PER_SOL / 2n; // keep >= 0.5 SOL cash
const MAX_SLIPPAGE_BPS = 1000;
const MAX_BUYS_PER_BATCH = 2;

const MIN_TRADES = 12;
const WINDOW_TRADES = 8;
const MIN_BUY_VOLUME_LAMPORTS = (LAMPORTS_PER_SOL * 35n) / 100n; // 0.35 SOL
const MIN_BUY_SHARE_NUM = 6; // >= 6 of the last 8 trades are buys (75%)
const MOMENTUM_MIN_BPS = 11_000n; // +10% vs price 8 trades ago
const SURGE_MIN_NUM = 3n; // recent-window volume >= 1.5x earlier average
const SURGE_MIN_DEN = 2n;
const ENTRY_MIN_BPS = 12_000n; // +20% vs first price
const ENTRY_MAX_BPS = 17_000n; // +70% cap: do not chase a top
const STILL_RISING_BPS = 10_800n; // 1.08x price at 5th trade
const MAX_AGE_SLOTS = 2250; // young: created within ~15 min (slot ~0.4s)
const MAX_TRADES_UNDECIDED = 120;

const TP_BPS = 11_600n; // +16% vs entry
const SL_BPS = 9600n; // -4% vs entry
const TRAIL_ARM_BPS = 11_000n; // peak >= +10% arms the trailing exit
const TRAIL_BPS = 8800n; // sell at 88% of peak (-12% from peak)
const HARD_EXIT_SLOTS = 1800; // ~12 min after entry

interface TradePoint {
  priceBps: bigint; // price vs first-seen price, in bps
  solLamports: bigint;
  isBuy: boolean;
}

interface Coin {
  firstVq: bigint;
  firstVt: bigint;
  firstSlot: number;
  trades: number;
  buyVol: bigint;
  sellVol: bigint;
  priceAt5Bps: bigint; // price ratio (bps vs first) at the 5th trade, 0n if unset
  recent: TradePoint[]; // last WINDOW_TRADES+ trades, oldest first
  decided: boolean;
}

interface Pos {
  entryBps: bigint;
  peakBps: bigint;
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const entries = new Map<string, Pos>();
let batchesSeen = 0;
let buysSent = 0;
let sellsSent = 0;

function priceBps(c: Coin, vq: bigint, vt: bigint): bigint {
  if (c.firstVt === 0n || c.firstVq === 0n || vt === 0n) return 10_000n;
  return (vq * c.firstVt * 10_000n) / (vt * c.firstVq);
}

await runBot({
  onHello(state) {
    // hello banner: bot name + paper budget, to stderr (stdout is the wire).
    console.error(
      `hello Conservative Selective Momentum Bot — paper budget ${state.hello.capital.lamports} lamports (10 SOL), max ${state.hello.caps.max_open_positions} open positions`,
    );
  },

  onBatch(state, batch) {
    batchesSeen += 1;
    // 1) Learn from this batch's events, in chain order.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            firstVq: BigInt(e.virtual_sol_reserves),
            firstVt: BigInt(e.virtual_token_reserves),
            firstSlot: e.slot,
            trades: 0, buyVol: 0n, sellVol: 0n, priceAt5Bps: 0n, recent: [], decided: false,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let c = coins.get(e.mint);
      if (c === undefined) {
        c = {
          firstVq: BigInt(e.virtual_sol_reserves), firstVt: BigInt(e.virtual_token_reserves),
          firstSlot: e.slot,
          trades: 0, buyVol: 0n, sellVol: 0n, priceAt5Bps: 0n, recent: [], decided: false,
        };
        coins.set(e.mint, c);
      }
      c.trades += 1;
      const sol = BigInt(e.sol_amount);
      if (e.is_buy) c.buyVol += sol; else c.sellVol += sol;
      const p = priceBps(c, BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      if (c.trades === 5) c.priceAt5Bps = p;
      c.recent.push({ priceBps: p, solLamports: sol, isBuy: e.is_buy });
      // Keep the last 9 trade points: the momentum base is the price 8 trades
      // ago, and the gate window is the most recent 8 trades.
      if (c.recent.length > WINDOW_TRADES + 1) c.recent.shift();
    }

    const orders: Array<BuyInput | SellInput> = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    let buysThisBatch = 0;

    // 2) Exits first, mints sorted. Record entry price when a position first appears.
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined || curve.complete) continue;
      if (pendingSells.has(mint)) continue; // a sell is already in flight
      const coin = coins.get(mint);
      const nowBps = coin === undefined
        ? 10_000n
        : priceBps(coin, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let pos = entries.get(mint);
      if (pos === undefined) {
        pos = { entryBps: nowBps, peakBps: nowBps, entrySlot: batch.slot };
        entries.set(mint, pos);
      }
      if (nowBps > pos.peakBps) pos.peakBps = nowBps;
      const tp = (pos.entryBps * TP_BPS) / 10_000n;
      const sl = (pos.entryBps * SL_BPS) / 10_000n;
      const trailArmed = pos.peakBps >= (pos.entryBps * TRAIL_ARM_BPS) / 10_000n;
      const trail = (pos.peakBps * TRAIL_BPS) / 10_000n;
      const hardExit = batch.slot - pos.entrySlot >= HARD_EXIT_SLOTS;
      let reason = '';
      if (nowBps >= tp) reason = 'take-profit';
      else if (nowBps <= sl) reason = 'stop-loss';
      else if (trailArmed && nowBps <= trail) reason = 'trailing';
      else if (hardExit) reason = 'time-exit';
      if (reason !== '') {
        if (orders.length >= caps.max_orders_per_batch) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sellsSent += 1;
        console.error(`orders: batch ${batch.seq} slot ${batch.slot} sell ${mint} reason=${reason} price_bps=${nowBps}`);
        entries.delete(mint);
      }
    }
    // Drop entry records for positions that are gone (filled sells / harness closes).
    for (const mint of [...entries.keys()].sort()) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }

    // 3) Entries, mints sorted. One buy per mint, decided once.
    const mints = [...coins.keys()].sort();
    for (const mint of mints) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0 || buysThisBatch >= MAX_BUYS_PER_BATCH) break;
      const c = coins.get(mint);
      if (c === undefined || c.decided) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) { c.decided = true; continue; }
      const nowBps = priceBps(c, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Too far gone without qualifying, or too old / too many trades: drop for good.
      if (nowBps > ENTRY_MAX_BPS || c.trades > MAX_TRADES_UNDECIDED) { c.decided = true; continue; }
      if (batch.slot - c.firstSlot > MAX_AGE_SLOTS) { c.decided = true; continue; }
      if (state.positions.has(mint)) { c.decided = true; continue; }
      if (c.trades < MIN_TRADES) continue;
      if (c.buyVol < MIN_BUY_VOLUME_LAMPORTS) continue;
      if (c.priceAt5Bps === 0n) continue;
      if (nowBps < (c.priceAt5Bps * STILL_RISING_BPS) / 10_000n) continue;
      if (nowBps < ENTRY_MIN_BPS) continue;
      // Short-window momentum: price now vs the price WINDOW_TRADES trades ago
      // (the oldest point kept), and the gate window is the most recent 8.
      if (c.recent.length < WINDOW_TRADES + 1) continue;
      const window = c.recent.slice(-WINDOW_TRADES);
      const firstInWindow = c.recent[c.recent.length - WINDOW_TRADES - 1].priceBps;
      if (firstInWindow === 0n) continue;
      if (nowBps < (firstInWindow * MOMENTUM_MIN_BPS) / 10_000n) continue;
      // Buy-side dominance in the window.
      let windowBuys = 0;
      let windowVol = 0n;
      for (const t of window) {
        if (t.isBuy) windowBuys += 1;
        windowVol += t.solLamports;
      }
      if (windowBuys < MIN_BUY_SHARE_NUM) continue;
      // Volume surge: window volume >= 1.5x the coin's earlier per-trade average.
      const earlierTrades = c.trades - WINDOW_TRADES;
      if (earlierTrades < 4) continue;
      const earlierVol = (c.buyVol + c.sellVol) - windowVol;
      // windowVol/8 >= 1.5 * earlierVol/earlierTrades  <=>  windowVol*earlierTrades*2 >= earlierVol*8*3
      if (windowVol * BigInt(earlierTrades) * SURGE_MIN_DEN < earlierVol * BigInt(WINDOW_TRADES) * SURGE_MIN_NUM) continue;
      c.decided = true;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx + CASH_RESERVE_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      buysSent += 1;
      buysThisBatch += 1;
      console.error(`orders: batch ${batch.seq} slot ${batch.slot} buy ${mint} amount=${amount} price_bps=${nowBps}`);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },

  onDone(state) {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR;
    console.error(
      `done Conservative Selective Momentum Bot — batches=${batchesSeen} buys=${buysSent} sells=${sellsSent} cash=${state.cash} open=${state.positions.size}`,
    );
    if (outDir !== undefined && outDir !== '') {
      try {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          join(outDir, 'run-summary.json'),
          JSON.stringify({ bot: 'Conservative Selective Momentum Bot', batches: batchesSeen, buys: buysSent, sells: sellsSent, cash_lamports: state.cash.toString(), open_positions: state.positions.size }, null, 2),
        );
      } catch {
        // Summary write is best-effort; the replay result never depends on it.
      }
    }
  },
}).catch((err: unknown) => {
  // With no input stream at all (e.g. `node main.ts` run bare to check it
  // starts from any cwd) the shim throws "input ended before hello": there
  // is nothing to replay, so exit cleanly instead of crashing. Any other
  // error still fails loudly — in grading, hello always arrives first.
  if (err instanceof Error && err.message.includes('input ended before hello')) {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR;
    if (outDir !== undefined && outDir !== '') {
      try {
        mkdirSync(outDir, { recursive: true });
      } catch {
        // best-effort only
      }
    }
    process.exit(0);
  }
  throw err;
});
