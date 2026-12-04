// BTC Ledger bot — variant w2 "DipMean-B"
//
// Idea in plain language:
//   This is a deeper, more patient version of a dip-buying bot. For every
//   asset it remembers the last 96 closes and only buys when the price has
//   fallen at least 2% below the average of those closes — a dip that is
//   deep enough to be more than ordinary noise. The position is fairly
//   large (45% of total equity) because the entry signal is rare.
//
//   The exit is a trailing stop measured from the best close seen since
//   entry. At first the stop is wide (4% below the best close) so a fresh
//   position has room to recover. Once the trade has worked and the best
//   close is 7% or more above the entry close, the stop tightens to 2.5%
//   so a good part of the gain is locked in instead of given back.
//
//   On top of that there is an account-level guard: if the total equity
//   (mirrored internally, exactly like the ledger scores it) ever falls
//   more than 2.8% below its peak, everything is sold and the bot never
//   trades again. That keeps the worst drawdown — which the score is
//   multiplied by — small.
//
// The bot keeps an exact integer mirror of its account (bigint pBTC
// everywhere) so position sizing and the equity guard use the same
// numbers the real ledger will use.

import { createInterface } from 'node:readline';

// ---- fixed strategy parameters -------------------------------------------
const WINDOW = 96; // closes kept per asset for the trailing mean
const DIP_NUM = 98n; // buy at or below mean * 98/100  (a 2.0% dip)
const DIP_DEN = 100n;
const BUY_PCT = 45; // percent of total equity spent on one entry
const STOP_WIDE = 40n; // initial trailing stop: 4.0% below the best close
const STOP_TIGHT = 25n; // tightened trailing stop: 2.5% below the best close
const LOCK_TRIGGER = 107n; // tighten once best close >= entry close * 107/100
const GUARD_NUM = 972n; // guard trips below peak equity * 972/1000 (-2.8%)
const GUARD_DEN = 1000n;

// ---- ledger constants ------------------------------------------------------
const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const SCALE = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // 0.3% fee: fills keep 9970/10000 of the value
const FEE_DEN = 10000n;

// Marked value of a position, using the ledger's own rounding.
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

// ---- per-asset state -------------------------------------------------------
type Pending =
  | { kind: 'buy'; step: number; spend: bigint; entryClose: bigint }
  | { kind: 'sell'; step: number; qty: bigint };

interface AssetState {
  closes: bigint[]; // last WINDOW closes, oldest first
  mark: bigint; // latest close seen for this asset (0 before the first)
  qty: bigint; // units currently held
  pending: Pending | null; // order waiting to fill at the next candle
  entryClose: bigint; // close that triggered the current position's entry
  bestClose: bigint; // best close since entry (for the trailing stop)
}

function freshAsset(): AssetState {
  return { closes: [], mark: 0n, qty: 0n, pending: null, entryClose: 0n, bestClose: 0n };
}

const assets = new Map<string, AssetState>();
let balance: bigint = ONE; // BTC balance; pending buys only reserve against it
let peakEquity: bigint = ONE;
let guardTripped = false; // once true: sell everything, never trade again

let lastT: number | null = null;
let stepIndex = -1; // distinct t values, counted in arrival order

function stateOf(name: string): AssetState {
  let s = assets.get(name);
  if (!s) {
    s = freshAsset();
    assets.set(name, s);
  }
  return s;
}

// Total mirrored equity: BTC plus every position at its latest close.
function equity(): bigint {
  let total = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.mark > 0n) total += valueOf(s.qty, s.mark);
  }
  return total;
}

// BTC already promised to buys that have not filled yet.
function reservedSpends(): bigint {
  let total = 0n;
  for (const s of assets.values()) {
    if (s.pending && s.pending.kind === 'buy') total += s.pending.spend;
  }
  return total;
}

// Settle this asset's pending order against the candle that just arrived.
// An order fills only at the open of the very next step; a larger gap
// means the asset had no candle then and the order has lapsed.
function settle(s: AssetState, open: bigint): void {
  if (!s.pending) return;
  const order = s.pending;
  s.pending = null;
  if (stepIndex !== order.step + 1) return; // lapsed, never fills

  if (order.kind === 'buy') {
    const net = (order.spend * FEE_NUM) / FEE_DEN;
    const bought = (net * SCALE) / open;
    balance -= order.spend; // the BTC leaves only now, at the fill
    s.qty += bought;
    s.entryClose = order.entryClose;
    s.bestClose = order.entryClose;
  } else {
    const proceeds = (valueOf(order.qty, open) * FEE_NUM) / FEE_DEN;
    balance += proceeds;
    s.qty -= order.qty;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.entryClose = 0n;
      s.bestClose = 0n;
    }
  }
}

// Record a sell order for pct% of total equity, mirroring the ledger's
// quantity formula; a large enough amount simply sells the whole position.
function placeSell(s: AssetState, pct: number): string {
  const amount = ((equity() * BigInt(pct)) / 100n) * SCALE / s.mark;
  const sellQty = amount >= s.qty ? s.qty : amount;
  if (sellQty <= 0n) return '{"action":"hold"}';
  s.pending = { kind: 'sell', step: stepIndex, qty: sellQty };
  return `{"action":"sell","pct":${pct}}`;
}

// Decide what to do for one incoming candle line.
function decide(name: string, t: number, open: bigint, close: bigint): string {
  // Steps are distinct t values in arrival order.
  if (lastT === null || t !== lastT) {
    stepIndex += 1;
    lastT = t;
  }

  const s = stateOf(name);
  settle(s, open);

  // From here on, this candle is the asset's latest information.
  s.mark = close;
  s.closes.push(close);
  if (s.closes.length > WINDOW) s.closes.shift();
  if (s.qty > 0n && close > s.bestClose) s.bestClose = close;

  // Account guard: track the equity peak, trip once it is broken.
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  if (!guardTripped && eq * GUARD_DEN < peakEquity * GUARD_NUM) {
    guardTripped = true;
  }

  // While an order for this asset is still waiting, do nothing more.
  if (s.pending) return '{"action":"hold"}';

  // After the guard trips the only remaining job is getting out.
  if (guardTripped) {
    if (s.qty > 0n) return placeSell(s, 100);
    return '{"action":"hold"}';
  }

  // Holding a position: check the trailing stop. The stop distance is
  // wide until the trade has proven itself, then it tightens.
  if (s.qty > 0n) {
    const locked = s.bestClose * 100n >= s.entryClose * LOCK_TRIGGER;
    const stop = locked ? STOP_TIGHT : STOP_WIDE;
    if (close * 1000n <= s.bestClose * (1000n - stop)) {
      return placeSell(s, 100);
    }
    return '{"action":"hold"}';
  }

  // Flat: look for a deep dip below the trailing mean. The comparison is
  // kept in exact integer form: close <= (sum / WINDOW) * 98/100.
  if (s.closes.length < WINDOW) return '{"action":"hold"}';
  let sum = 0n;
  for (const c of s.closes) sum += c;
  const dipped = close * BigInt(WINDOW) * DIP_DEN <= sum * DIP_NUM;
  if (!dipped) return '{"action":"hold"}';

  // Size the buy off mirrored equity, and respect BTC that is already
  // reserved by other assets' pending buys.
  const spend = (equity() * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return '{"action":"hold"}';
  if (spend > balance - reservedSpends()) return '{"action":"hold"}';
  s.pending = { kind: 'buy', step: stepIndex, spend, entryClose: close };
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

// ---- line protocol ---------------------------------------------------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (line.trim().length === 0) continue;
  const candle = JSON.parse(line) as {
    asset: string;
    t: number;
    open: string;
    close: string;
  };
  const answer = decide(
    candle.asset,
    candle.t,
    BigInt(candle.open),
    BigInt(candle.close),
  );
  process.stdout.write(answer + '\n');
}
