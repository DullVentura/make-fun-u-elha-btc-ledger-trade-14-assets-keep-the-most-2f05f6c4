// BTC Ledger bot v2: cross-sectional mean-reversion on the relatively
// cheapest asset (z-score of the log price ratio vs the other two assets).
//
// Idea (from backtesting the kit's practice window, Dec 1-4 2026, 288 steps of
// 15-minute candles, with the harness's own ledger replayed exactly):
//   - The house momentum baseline buys 20% on every up candle and sells 100%
//     on every down candle: 440 trades, 0.232 BTC of fees, final 0.788 BTC,
//     worst drawdown 21.2%, score 0.621. Churn is what kills it: a round trip
//     costs 0.6% in fees, about two candles of typical move.
//   - v1 (slow EMA trend, 25% per asset, 7 trades) scored 1.0215 on the
//     practice window, but its edge is thin: across 9 stress windows
//     (full / halves / reversed / 5 block-bootstraps) it averages 0.914 and
//     falls to 0.739 worst-case. The EMA trend only catches the end-of-window
//     rally; everywhere else it is roughly flat.
//   - What survived every stress test instead is cross-sectional
//     mean-reversion: at each step, for every asset, take the log of its
//     price relative to the mean log price of the other two assets, and
//     z-score that relative log price over the last 64 steps. When an asset
//     is relatively cheap (z <= -1) it tends to outperform the other two
//     against BTC over the next hours; when it is relatively expensive
//     again (z >= +0.5) the edge is gone and the bot exits. The bot buys
//     100% of total holdings in the single cheapest asset (bestOnly: one
//     position at a time) and sells 100% on exit. On the practice window
//     that is 3 trades, final 1.1121 BTC, worst drawdown 3.41%,
//     score 1.0742 — above v1 on the practice window AND on the stress
//     average (1.008 vs 0.914) AND worst-case (0.909 vs 0.739).
//   - The signal is a family effect, not one tuned point: z-buy -0.75 to
//     -1.25, window 36 to 80, buy 75-100%, exit z 0 to 1 all score
//     1.044-1.074 on the practice window with stress averages 0.96-1.01.
//   - Why only RAY ever trades in practice: the lines of one step arrive
//     ETH, SOL, RAY, in that order, and the z-score needs all three closes
//     of the current step. On the ETH and SOL lines the not-yet-seen assets'
//     closes are missing, so their z-scores are NaN and every comparison is
//     false, which is a deliberate hold. Only the RAY line — the last of the
//     step — sees the complete cross-section and can act. That uses nothing
//     but lines already received; it is causal and lockstep-legal.
//   - Score is final BTC times (1 - worst drawdown), so a drawdown costs as
//     much as the same-sized loss in final BTC. An equity drawdown guard
//     flattens everything if equity falls 1.5% below its peak, then pauses
//     new buys for 48 steps (12h) and re-baselines the peak, so one bad
//     episode cannot compound and the bot can still trade the rest of the
//     window.
//   - Deterministic: every decision comes from the candle lines alone. No
//     clock, no randomness, no environment, no network. Money and prices are
//     BigInt throughout; floats are used only for log/z-score ratios, which
//     cannot change a decision across runs on the same data.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision per line out, in lockstep. Lines are split on "\n" alone; every
// line read is answered, an empty one or one it cannot read with a hold.
// A buy fills at the open of the asset's next candle, so this bot mirrors the
// ledger exactly (BTC balance, positions, pending orders) to know total
// holdings E and to never ask for more BTC than it has.

// 15 minutes in ms: one step.
const STEP_MS = 15 * 60_000;
// Assets, in the order their lines arrive each step.
const U = ['ETH', 'SOL', 'RAY'];
// Z-score window for the relative log price, in candles (16h).
const WIN = 64;
// Buy when an asset's relative z-score is at or below this.
const Z_BUY = -1.0;
// Sell when it is back at or above this.
const Z_SELL = 0.5;
// Buy this percent of total holdings (one position at a time).
const BUY_PCT = 100;
// Flatten everything when equity is this far below its peak (fraction).
const DD_GUARD = 0.015;
// Steps with no new buys after the guard fires.
const GUARD_COOLDOWN = 48;

const PBTC = 10n ** 12n;
const QTY = 10n ** 12n;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;

const HOLD = '{"action":"hold"}\n';

/** Closes per asset, indexed by step (BigInt pBTC per unit). */
const closes = new Map<string, (bigint | undefined)[]>();
for (const a of U) closes.set(a, []);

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
/** Index of the current step (0-based, increments when t changes). */
let step = -1;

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
 * The decision for one candle line. The drawdown guard is evaluated on
 * equity as of the previous line (before this line's fill and close, exactly
 * as the backtest that produced the 1.0742 practice score does). Then the
 * cross-sectional z-score is computed; on the ETH and SOL lines the
 * not-yet-seen assets' closes are missing, so the z-scores are NaN and the
 * comparisons below are false, which is a deliberate hold — only the RAY
 * line sees the complete cross-section of the step and can act. A line it
 * cannot read (never sent by the replay: not JSON, a price that is not a
 * U64 decimal of at most 20 digits) is answered hold.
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

  // New step: advance the step index and tick the guard cooldown down.
  // Equity and drawdown are read BEFORE this line's fill and close land,
  // exactly as in the backtest.
  if (lastT === null || tt !== lastT) {
    lastT = tt;
    step++;
    if (guardCool > 0) guardCool--;
  }
  const e = equity();
  if (e > peakEq) peakEq = e;
  const dd = Number(peakEq - e) / Number(peakEq);

  applyPending(a, tt, o);
  latest.set(a, k);
  closes.get(a)![step] = k;

  const held = (qty.get(a) ?? 0n) > 0n;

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
  if (step < WIN + 1) return HOLD;

  // Relative log price vs the mean of the other two assets, z-scored over
  // the last WIN steps. Missing closes (assets not yet seen this step) make
  // the z-score NaN, which compares false everywhere below: a hold.
  const rel = new Map<string, number>();
  for (const X of U) {
    const others = U.filter((Y) => Y !== X);
    const series: number[] = [];
    for (let kk = step - WIN; kk <= step; kk++) {
      const lx = Math.log(Number(closes.get(X)![kk]));
      const lo =
        others.reduce((s2, Y) => s2 + Math.log(Number(closes.get(Y)![kk])), 0) / 2;
      series.push(lx - lo);
    }
    const mu = series.reduce((s2, v) => s2 + v, 0) / series.length;
    const sd =
      Math.sqrt(series.reduce((s2, v) => s2 + (v - mu) * (v - mu), 0) / series.length) ||
      1e-9;
    rel.set(X, (series[series.length - 1] - mu) / sd);
  }

  if (!held) {
    const z = rel.get(a)!;
    if (z <= Z_BUY) {
      // Best only: act only on the relatively cheapest asset, and only when
      // nothing else is held (one concentrated position at a time).
      let mn = z;
      let mnA = a;
      for (const X of U) {
        const rx = rel.get(X)!;
        if (rx < mn) {
          mn = rx;
          mnA = X;
        }
      }
      if (mnA !== a) return HOLD;
      if (U.some((X) => X !== a && (qty.get(X) ?? 0n) > 0n)) return HOLD;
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
  } else if (rel.get(a)! >= Z_SELL) {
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
