// BTC Ledger bot v3: cross-sectional mean-reversion with scale-in entries,
// a looser drawdown guard, and a high-volatility entry filter.
//
// v2 bought 100% of holdings in the single relatively cheapest asset
// (z-score of the log price ratio vs the other two assets, window 64,
// buy z <= -1.0, sell z >= +0.5) and flattened on a 1.5% equity drawdown.
// It scored 1.0742 on the practice window, averaging 1.008 over 9 stress
// windows (full / halves / reversed / 5 block-bootstraps), worst 0.909.
//
// v3 keeps that signal and changes three things, each chosen because it
// improved the stress windows as a family, not at one tuned point:
//   1. Scale-in instead of all-in: buy 50% of holdings at z <= -1.0, then
//      add the other 50% only if the asset gets cheaper still
//      (z <= -1.25) while held. Averaging into relative cheapness beats
//      committing everything at the first threshold, and half the capital
//      stays in BTC when the signal does not deepen.
//   2. Drawdown guard 2.5% instead of 1.5%: the 1.5% guard flattened into
//      ordinary noise and then sat out 48 steps of the recovery. At 2.5%
//      it still caps a bad episode (score is final BTC x (1 - worst
//      drawdown)) without whipsawing. Guard values 2.0-2.75% all beat
//      1.5% on the stress windows; 3%+ starts costing on the practice
//      window itself.
//   3. Volatility gate: skip a new entry when the asset's own realized
//      volatility (RMS of the last 24 log returns) exceeds 0.9% per
//      15-minute candle. In that regime the 0.3%-per-side fee and the
//      drawdown term dominate the mean-reversion edge. Gates from 0.7%
//      to 1.2% behave alike; 0.9% is the middle of the plateau.
// On the practice window v3 scores 1.0778 (final 1.1157 BTC, worst
// drawdown 3.40%, 5 trades) vs v2's 1.0742; over the same 9 stress
// windows it averages 1.034 with worst 1.000, and over 60 additional
// block-bootstrap windows (blocks of 6/12/24 steps) it averages 1.047
// against v2's 0.988, winning 46 of 60 paired windows. House baselines
// on the practice window: hold 1.000000 (0 trades, no prize), momentum
// 0.620892 (440 trades).
//
// Lines of one step arrive ETH, SOL, RAY; the z-score needs all three
// closes of the step, so on the ETH and SOL lines the missing closes make
// the z-scores NaN and every comparison false — a deliberate hold. Only
// the RAY line sees the complete cross-section and can act. That uses
// nothing but lines already received: causal and lockstep-legal.
// Deterministic: no clock, no randomness, no network, no environment.
// Money and prices are BigInt; floats only for log/z-score ratios.
//
// Protocol agent-fun/btc-ledger/v1: one JSON object per line in, one
// decision per line out. A buy fills at the open of the asset's next
// candle, so the bot mirrors the ledger exactly (BTC balance, positions,
// pending orders) to know total holdings E and never ask for more BTC
// than it has.

const STEP_MS = 15 * 60_000;
const U = ['ETH', 'SOL', 'RAY'];
const WIN = 64;
const Z_BUY = -1.0;
const Z_ADD = -1.25;
const Z_SELL = 0.5;
const BUY_PCT = 50;
const ADD_PCT = 50;
const DD_GUARD = 0.025;
const GUARD_COOLDOWN = 48;
const VOL_GATE = 0.009;
const VOL_WIN = 24;

const PBTC = 10n ** 12n;
const QTY = 10n ** 12n;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;
const HOLD = '{"action":"hold"}\n';

const closes = new Map<string, (bigint | undefined)[]>();
for (const a of U) closes.set(a, []);

let btc = PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
const pending = new Map<string, { side: 'buy' | 'sell'; amount: bigint; t: number }>();
const added = new Map<string, boolean>();

function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

let peakEq = PBTC;
let guardCool = 0;
let lastT: number | null = null;
let step = -1;

function applyPending(asset: string, t: number, open: bigint): void {
  const p = pending.get(asset);
  if (p === undefined) return;
  pending.delete(asset);
  if (t !== p.t + STEP_MS) return;
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY) / open;
    if (q === 0n) return;
    btc -= p.amount;
    qty.set(asset, (qty.get(asset) ?? 0n) + q);
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    qty.set(asset, (qty.get(asset) ?? 0n) - p.amount);
  }
}

function tryBuy(a: string, tt: number, e: bigint, pct: number): string | null {
  let reserved = 0n;
  for (const p of pending.values()) if (p.side === 'buy') reserved += p.amount;
  const spend = (e * BigInt(pct)) / 100n;
  if (spend > 0n && spend <= btc - reserved) {
    pending.set(a, { side: 'buy', amount: spend, t: tt });
    return `{"action":"buy","pct":${pct}}\n`;
  }
  return null;
}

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
  if (!closes.has(a)) closes.set(a, []);

  // Equity/drawdown read before this line's fill and close land, exactly
  // as in the backtest that produced the numbers above.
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

  if (dd > DD_GUARD && guardCool === 0) {
    if (held) {
      pending.set(a, { side: 'sell', amount: qty.get(a)!, t: tt });
      added.set(a, false);
      return '{"action":"sell","pct":100}\n';
    }
    guardCool = GUARD_COOLDOWN;
    peakEq = e;
    return HOLD;
  }
  if (guardCool > 0) return HOLD;
  if (step < WIN + 1) return HOLD;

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

  if (held) {
    if (rel.get(a)! >= Z_SELL) {
      pending.set(a, { side: 'sell', amount: qty.get(a)!, t: tt });
      added.set(a, false);
      return '{"action":"sell","pct":100}\n';
    }
    // Scale in once if relative cheapness deepens.
    if (!added.get(a) && rel.get(a)! <= Z_ADD) {
      const r = tryBuy(a, tt, e, ADD_PCT);
      if (r !== null) {
        added.set(a, true);
        return r;
      }
    }
    return HOLD;
  }

  const z = rel.get(a)!;
  if (z <= Z_BUY) {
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
    // Volatility gate: skip entries in extreme own-asset volatility.
    let s2 = 0;
    let cnt = 0;
    for (let kk = step - VOL_WIN + 1; kk <= step; kk++) {
      const cur = closes.get(a)![kk];
      const prev = closes.get(a)![kk - 1];
      if (cur !== undefined && prev !== undefined) {
        const r = Math.log(Number(cur) / Number(prev));
        s2 += r * r;
        cnt++;
      }
    }
    if (Math.sqrt(s2 / Math.max(cnt, 1)) > VOL_GATE) return HOLD;
    const r = tryBuy(a, tt, e, BUY_PCT);
    if (r !== null) {
      added.set(a, false);
      return r;
    }
  }
  return HOLD;
}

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
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
