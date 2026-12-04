// DipMean-B — BTC Ledger bot, variant w2.
//
// Idea in plain language:
//   * For each asset, keep the mean of the last 96 closes. When we hold
//     nothing of an asset and its price closes at least 2% below that
//     mean, the asset looks "dipped" relative to its recent range, so we
//     buy with 45% of total account equity.
//   * While holding, we follow the best close seen since entry. The exit
//     is a trailing stop: normally 4% under that best close, but once the
//     best close is 7% or more above the entry price the stop tightens
//     to 2.5%, locking in more of the profit. A close at or below the
//     stop sells the whole position.
//   * Account guard: if mirrored equity ever falls more than 2.8% below
//     its peak, we sell everything and never trade again. Capital
//     preservation beats squeezing out one more dip.
//
// The bot keeps an exact bigint mirror of the grader's ledger so that
// position sizes are computed from the same equity, fees and fill
// prices the grader will use: orders are sized at decision time, fill
// at the next candle's open of the same asset, cost a 0.3% fee, and
// lapse if that asset skips the next step.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ONE: bigint = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT: bigint = 1_000_000_000_000n; // quantities are counted in 1e-12 units
const FEE_NUM = 9970n; // fills keep 99.70% (0.3% fee)
const FEE_DEN = 10000n;

const MEAN_WINDOW = 96; // trailing closes in the reference mean
const DIP_FRACTION = 0.02; // buy when close <= mean * (1 - DIP_FRACTION)
const BUY_PCT = 45; // percent of total equity spent on a dip entry
const SELL_PCT = 100; // exits always close the whole position

const STOP_WIDE = 0.04; // trailing stop width before the profit lock arms
const STOP_TIGHT = 0.025; // trailing stop width once the lock is armed
const LOCK_GAIN = 0.07; // best close >= entry * (1 + LOCK_GAIN) arms the lock

const GUARD_DRAWDOWN = 0.028; // equity down >2.8% from peak -> halt forever

// ---------------------------------------------------------------------------
// Mirror state
// ---------------------------------------------------------------------------

type PendingOrder =
  | { side: "buy"; spend: bigint; step: number }
  | { side: "sell"; qty: bigint; step: number };

interface AssetState {
  closes: number[]; // every close seen, as a plain number for mean/stop maths
  mark: bigint; // latest close (pBTC), used to value the position
  qty: bigint; // held quantity, in 1e-12 units
  pending: PendingOrder | null; // at most one open order per asset
  entryPrice: number; // open price the current position filled at (0 = flat)
  bestClose: number; // highest close since entry
}

function newAsset(): AssetState {
  return { closes: [], mark: 0n, qty: 0n, pending: null, entryPrice: 0, bestClose: 0 };
}

const assets = new Map<string, AssetState>();
let btcBalance: bigint = ONE;
let stepIndex = -1; // index of the current step (distinct t values, from 0)
let lastT: string | null = null;
let peakEquity: bigint = ONE;
let halted = false; // true once the account guard has fired

function stateFor(name: string): AssetState {
  let s = assets.get(name);
  if (!s) {
    s = newAsset();
    assets.set(name, s);
  }
  return s;
}

// Position value in pBTC, exactly as the ledger computes it.
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

// Total mirrored equity: cash plus every position at its latest close.
function totalEquity(): bigint {
  let total = btcBalance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.mark > 0n) total += valueOf(s.qty, s.mark);
  }
  return total;
}

// BTC already committed to buy orders that have not filled yet.
function reservedSpends(except: AssetState): bigint {
  let reserved = 0n;
  for (const s of assets.values()) {
    if (s !== except && s.pending?.side === "buy") reserved += s.pending.spend;
  }
  return reserved;
}

// ---------------------------------------------------------------------------
// Settlement: apply (or lapse) the pending order for one asset at the open
// of the candle that just arrived.
// ---------------------------------------------------------------------------

function settle(s: AssetState, open: bigint): void {
  const order = s.pending;
  if (!order) return;

  if (order.step !== stepIndex - 1) {
    // The candle right after the decision did not carry this asset (or
    // this is not that candle at all): the order lapses, never fills.
    s.pending = null;
    return;
  }

  s.pending = null;
  if (order.side === "buy") {
    // Fee comes off the spend first, then convert to a quantity at open.
    const afterFee = (order.spend * FEE_NUM) / FEE_DEN;
    const qty = (afterFee * UNIT) / open;
    btcBalance -= order.spend;
    s.qty += qty;
    // The profit lock is measured from the entry *close*: the first
    // close printed while we hold the position. That close is only
    // known once the fill candle's line is fully read, so mark the
    // anchor as unset (-1) here; the main loop fixes it below.
    s.entryPrice = -1;
    s.bestClose = 0;
  } else {
    const proceeds = (valueOf(order.qty, open) * FEE_NUM) / FEE_DEN;
    btcBalance += proceeds;
    s.qty -= order.qty;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.entryPrice = 0;
      s.bestClose = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Order placement helpers. Each returns the JSON decision for this line.
// ---------------------------------------------------------------------------

function placeBuy(s: AssetState): string {
  const equity = totalEquity();
  const spend = (equity * BigInt(BUY_PCT)) / 100n;
  // The ledger rejects a buy whose spend exceeds cash minus the spends
  // of other buys still waiting to fill; skip rather than desync.
  if (spend <= 0n || spend > btcBalance - reservedSpends(s)) {
    return '{"action":"hold"}';
  }
  s.pending = { side: "buy", spend, step: stepIndex };
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

function placeSellAll(s: AssetState): string {
  const equity = totalEquity();
  const closePrice = s.mark;
  if (s.qty <= 0n || closePrice <= 0n) return '{"action":"hold"}';
  // Mirror the ledger's sell sizing: pct of equity converted at the
  // latest close; if that reaches the whole position, sell it all.
  let amount = ((equity * BigInt(SELL_PCT)) / 100n) * UNIT / closePrice;
  if (amount >= s.qty) amount = s.qty;
  if (amount <= 0n) return '{"action":"hold"}';
  s.pending = { side: "sell", qty: amount, step: stepIndex };
  return `{"action":"sell","pct":${SELL_PCT}}`;
}

// ---------------------------------------------------------------------------
// Strategy decision for one candle line (after settlement + mark update).
// ---------------------------------------------------------------------------

function decide(s: AssetState, closeNumber: number): string {
  // Account guard: measure equity against its peak on every line. Once
  // it fires we only ever sell; the flag is never cleared.
  const equity = totalEquity();
  if (equity > peakEquity) peakEquity = equity;
  if (!halted && peakEquity > 0n) {
    const drop = Number(peakEquity - equity) / Number(peakEquity);
    if (drop > GUARD_DRAWDOWN) halted = true;
  }
  if (halted) {
    if (s.qty > 0n && !s.pending) return placeSellAll(s);
    return '{"action":"hold"}';
  }

  // One pending order per asset: while one is open, do nothing.
  if (s.pending) return '{"action":"hold"}';

  if (s.qty > 0n) {
    // Trailing stop from the best close since entry. The stop tightens
    // once the trade has run far enough for the profit lock to arm.
    if (closeNumber > s.bestClose) s.bestClose = closeNumber;
    const lockArmed = s.entryPrice > 0 && s.bestClose >= s.entryPrice * (1 + LOCK_GAIN);
    const width = lockArmed ? STOP_TIGHT : STOP_WIDE;
    const stopPrice = s.bestClose * (1 - width);
    if (closeNumber <= stopPrice) return placeSellAll(s);
    return '{"action":"hold"}';
  }

  // Flat: dip entry against the trailing 96-close mean. We need the full
  // window so the mean describes a real range, not the opening steps.
  if (s.closes.length >= MEAN_WINDOW) {
    const window = s.closes.slice(-MEAN_WINDOW);
    let sum = 0;
    for (const c of window) sum += c;
    const mean = sum / MEAN_WINDOW;
    if (closeNumber <= mean * (1 - DIP_FRACTION)) return placeBuy(s);
  }
  return '{"action":"hold"}';
}

// ---------------------------------------------------------------------------
// Main loop: one JSON candle line in, exactly one JSON decision line out.
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;

  const candle = JSON.parse(trimmed) as {
    asset: string;
    t: number;
    open: string;
    close: string;
  };

  // Steps are distinct t values in arrival order.
  const tKey = String(candle.t);
  if (tKey !== lastT) {
    stepIndex += 1;
    lastT = tKey;
  }

  const s = stateFor(candle.asset);
  const open = BigInt(candle.open);
  const close = BigInt(candle.close);

  // Fills happen at this step's open, before this step's decision.
  settle(s, open);

  // Now record the new mark and close, then decide.
  s.mark = close;
  const closeNumber = Number(close);
  s.closes.push(closeNumber);

  // If a buy filled at this candle's open, its close is the entry
  // anchor: seed both the entry price and the trailing best with it.
  if (s.qty > 0n && s.entryPrice < 0) {
    s.entryPrice = closeNumber;
    s.bestClose = closeNumber;
  }

  console.log(decide(s, closeNumber));
}
