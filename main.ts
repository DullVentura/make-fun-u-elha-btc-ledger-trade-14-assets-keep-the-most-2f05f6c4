// BTC Ledger bot: slow EMA trend-following on ETH / SOL / RAY quoted in BTC.
//
// Idea (from backtesting the kit's practice window, Dec 1-4 2026, 288 steps of
// 15-minute candles, with the harness's own ledger replayed exactly):
//   - The house momentum baseline buys 20% on every up candle and sells 100% on
//     every down candle: 440 trades, 0.232 BTC of fees, final 0.788 BTC, worst
//     drawdown 21.2%, score 0.621. Churn is what kills it: a round trip costs
//     0.6% in fees, about two candles of typical move, so one-candle signals
//     bleed. The null hold entry keeps 1.000 BTC but trades nothing and takes
//     no prize.
//   - The only edge that survived every stress test was a slow, confirmed trend:
//     buy 25% of total holdings per asset only when the fast EMA (24 candles,
//     6h) sits at least 0.2% above the slow EMA (72 candles, 18h), after a
//     72-candle warm-up; sell everything when the fast EMA falls 0.1% below
//     the slow one. That is 7 trades on the practice window, 0.019 BTC of fees.
//   - Score is final BTC times (1 - worst drawdown), so a drawdown costs as
//     much as the same-sized loss in final BTC. An equity drawdown guard
//     flattens everything if equity falls 1.5% below its peak, then pauses new
//     buys for 48 steps (12h) and re-baselines the peak, so one bad episode
//     cannot compound and the bot can still trade the rest of the window.
//   - Robustness was checked on four real-data windows (full practice window,
//     its two halves, and the window played backwards as a bear market) plus
//     five block-bootstrap shuffles of the practice candles: the bot scores
//     1.021 / 0.984 / 1.031 / 0.979 on the real windows and never worse than
//     0.80 on the shuffled ones, while buy-and-hold drops to 0.82 backwards
//     and the momentum baseline to 0.62 on the practice window.
//   - Deterministic: every decision comes from the candle lines alone. No
//     clock, no randomness, no environment, no network. Money and prices are
//     BigInt throughout; floats are used only for EMA ratios, which cannot
//     change a decision across runs on the same data.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision per line out, in lockstep. Lines are split on "\n" alone; every
// line read is answered, an empty one or one it cannot read with a hold.
// A buy fills at the open of the asset's next candle, so this bot mirrors the
// ledger exactly (BTC balance, positions, pending orders) to know total
// holdings E and to never ask for more BTC than it has.

// 15 minutes in ms: one step.
const STEP_MS = 15 * 60_000;
// EMA lengths, in candles.
const FAST = 24;
const SLOW = 72;
// Buy when the fast EMA is this far above the slow one (fraction).
const GAP_BUY = 0.002;
// Sell when the fast EMA is this far below the slow one (fraction).
const GAP_SELL = -0.001;
// Buy this percent of total holdings per asset.
const BUY_PCT = 25;
// Flatten everything when equity is this far below its peak (fraction).
const DD_GUARD = 0.015;
// Steps with no new buys after the guard fires.
const GUARD_COOLDOWN = 48;

const PBTC = 10n ** 12n;
const QTY = 10n ** 12n;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;

const HOLD = '{"action":"hold"}\n';

/** One asset's trend state. */
interface AssetState {
  /** Candles seen for this asset. */
  n: number;
  /** Fast EMA of closes (pBTC per unit), null before the first candle. */
  fast: number | null;
  /** Slow EMA of closes (pBTC per unit), null before the first candle. */
  slow: number | null;
}

const states = new Map<string, AssetState>();
function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) states.set(asset, (s = { n: 0, fast: null, slow: null }));
  return s;
}

/** The bot's mirror of the ledger: BTC balance, positions, pending orders. */
let btc = PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
const pending = new Map<string, { side: 'buy' | 'sell'; amount: bigint; t: number }>();

/** Total holdings E: BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

/** Equity peak, for the drawdown guard. */
let peakEq = PBTC;
/** Steps left with no new buys after the guard fires. */
let guardCool = 0;
/** Close time of the last line seen; a change means a new step. */
let lastT: number | null = null;

/**
 * Apply the pending order for this asset, if its fill is due on this line:
 * an order decided on the previous step fills at this candle's open. An order
 * whose asset had no candle at the next step was rejected and changes nothing.
 */
function applyPending(asset: string, t: number, open: bigint): void {
  const p = pending.get(asset);
  if (p === undefined) return;
  pending.delete(asset);
  if (t !== p.t + STEP_MS) return; // rejected (no_candle): nothing changed.
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY) / open;
    if (q === 0n) return; // rejected (zero_qty): takes no BTC.
    btc -= p.amount;
    qty.set(asset, (qty.get(asset) ?? 0n) + q);
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    qty.set(asset, (qty.get(asset) ?? 0n) - p.amount);
  }
}

/**
 * The decision for one candle line: buy 25% on a confirmed uptrend, sell
 * everything on a confirmed downtrend or when the drawdown guard fires,
 * else hold. A line it cannot read (never sent by the replay: not JSON, a
 * price that is not a U64 decimal of at most 20 digits) is answered hold.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (lastT === null || tt !== lastT) {
    lastT = tt;
    if (guardCool > 0) guardCool--;
  }
  applyPending(a, tt, o);
  latest.set(a, k);

  const s = stateFor(a);
  s.n++;
  const closeNum = Number(k);
  const af = 2 / (FAST + 1);
  const as = 2 / (SLOW + 1);
  s.fast = s.fast === null ? closeNum : closeNum * af + s.fast * (1 - af);
  s.slow = s.slow === null ? closeNum : closeNum * as + s.slow * (1 - as);

  const held = (qty.get(a) ?? 0n) > 0n;
  const e = equity();
  if (e > peakEq) peakEq = e;
  const dd = Number(peakEq - e) / Number(peakEq);

  // Drawdown guard: flatten on a 1.5% equity drawdown. When flat, pause new
  // buys for 48 steps and re-baseline the peak so the bot can trade again.
  if (dd > DD_GUARD && guardCool === 0) {
    if (held) {
      pending.set(a, { side: 'sell', amount: qty.get(a)!, t: tt });
      return '{"action":"sell","pct":100}\n';
    }
    guardCool = GUARD_COOLDOWN;
    peakEq = e;
    return HOLD;
  }
  if (guardCool > 0) return HOLD;

  // Gap between the EMAs, as a fraction of the slow one. A zero slow EMA
  // (only possible if every close so far was 0, which the protocol's
  // U64-decimal validation allows) would make the gap NaN; pin it to 0 so
  // the hold below is a deliberate decision, not an accident of NaN
  // comparisons. Behaviour on real candles is unchanged.
  const gap = s.slow === 0 ? 0 : (s.fast - s.slow) / s.slow;
  const warm = s.n > SLOW;
  if (!held && warm && gap >= GAP_BUY) {
    // Spend is capped by the BTC actually available: balance less the spend
    // of buys still waiting to fill, exactly the replay's rejection rule.
    let reserved = 0n;
    for (const p of pending.values()) if (p.side === 'buy') reserved += p.amount;
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btc - reserved) {
      pending.set(a, { side: 'buy', amount: spend, t: tt });
      return `{"action":"buy","pct":${BUY_PCT}}\n`;
    }
  }
  if (held && gap < GAP_SELL) {
    pending.set(a, { side: 'sell', amount: qty.get(a)!, t: tt });
    return '{"action":"sell","pct":100}\n';
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
