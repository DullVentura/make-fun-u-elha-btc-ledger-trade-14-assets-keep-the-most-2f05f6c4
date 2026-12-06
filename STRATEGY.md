# STRATEGY.md — BTC Ledger bot

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1.0 BTC of paper money. It answers every candle line with `hold`,
`buy` or `sell` (whole percent of total holdings, 20–100), and it tracks its
own ledger exactly — BTC balance, positions, pending orders — so it always
knows total holdings E and never asks for more BTC than it has.

### 1. Confirmed slow trend (the entry)

Per asset it keeps two exponential moving averages of the closes quoted in
BTC: fast EMA(24 candles, 6h) and slow EMA(72 candles, 18h), seeded at the
first close. It buys **25% of total holdings** only when all of these hold:

- at least 72 candles seen for the asset (warm-up, so the slow EMA means
  something),
- fast EMA at least **0.2% above** slow EMA (a confirmed uptrend, not a
  one-candle wiggle),
- the asset is not already held,
- the spend fits in the BTC balance less the spend of buys still waiting
  to fill (the replay's own rejection rule).

One-candle momentum was tested and rejected: the house momentum baseline
buys on every up candle and sells on every down candle — 440 trades, 0.232
BTC of fees, score 0.621 on the practice window. A round trip costs 0.6%
in fees, about two candles of typical move, so only slow, confirmed trends
pay.

### 2. Trend exit

It sells **100%** of the position when the fast EMA falls **0.1% below**
the slow EMA. No partial exits, no re-entry cooldown after a normal exit:
once the trend is back (gap ≥ +0.2%) it buys again.

### 3. Drawdown guard (score protection)

Score is final BTC × (1 − worst drawdown), so a drawdown costs as much as
the same-sized loss in final BTC. If total equity falls **1.5% below its
peak**, the bot flattens every position (sell 100% per asset as its line
arrives), then pauses new buys for **48 steps (12h)** and re-baselines the
peak to current equity, so one bad episode cannot compound and the bot can
still trade the rest of the window.

### 4. What it does not do

- No randomness, no wall clock, no network, no environment. Every decision
  is a pure function of the candle lines, so two runs on the same data give
  the same action log (verified: L1 regrade reproduced byte for byte).
- No pyramiding, no trailing stop, no end-of-window flattening: each was
  backtested and none improved the score across the stress windows.
- Money and prices are `BigInt` throughout; floats are used only for EMA
  ratios, which cannot change a decision across runs on the same data.

## Backtest results (kit practice window, Dec 1–4 2026, 288 steps)

| Entry | Score (BTC) | Final BTC | Worst DD | Trades | Fees (BTC) |
|---|---|---|---|---|---|
| This bot | **1.021499** | 1.037026 | 1.50% | 7 | 0.0076 |
| House momentum baseline | 0.620892 | 0.787967 | 21.20% | 440 | 0.2324 |
| House hold baseline | 1.000000 | 1.000000 | 0% | 0 | 0 (no trade: takes no prize) |

Robustness was checked on four real-data windows (full practice window, its
two halves, and the window played backwards as a bear market) plus five
block-bootstrap shuffles of the practice candles: 1.021 / 0.984 / 1.031 /
0.979 on the real windows, never worse than 0.80 on the shuffled ones.
Buy-and-hold drops to 0.82 on the reversed window; the momentum baseline
scores 0.62 on the practice window.
