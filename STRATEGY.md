# STRATEGY.md — BTC Ledger bot v2

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1.0 BTC of paper money. It answers every candle line with `hold`, `buy`
or `sell` (whole percent of total holdings, 20–100), and it tracks its own
ledger exactly — BTC balance, positions, pending orders — so it always knows
total holdings E and never asks for more BTC than it has.

### 1. Cross-sectional mean-reversion (the entry)

Per step, for every asset, the bot takes the log of its price relative to the
mean log price of the other two assets, and z-scores that relative log price
over the last **64 steps (16h)**. It buys **100% of total holdings** in the
single relatively cheapest asset only when all of these hold:

- at least 65 steps seen (warm-up, so the z-score means something),
- that asset's relative z-score is at or below **−1.0** (relatively cheap —
  it tends to outperform the other two against BTC over the next hours),
- it is the cheapest of the three by z-score (best only),
- no other asset is held (one concentrated position at a time),
- the spend fits in the BTC balance less the spend of buys still waiting
  to fill (the replay's own rejection rule).

In practice the decision is made on the RAY line: the lines of one step
arrive ETH, SOL, RAY, in that order, and the z-score needs all three closes
of the current step. On the ETH and SOL lines the not-yet-seen assets'
closes are missing, so their z-scores are NaN and every comparison is
false, which is a deliberate hold. Only the RAY line — the last of the
step — sees the complete cross-section and can act. That uses nothing but
lines already received; it is causal and lockstep-legal.

### 2. Mean-reversion exit

It sells **100%** of the position when the asset's relative z-score is back
at or above **+0.5** — the relative cheapness is gone, so the edge is gone.
No partial exits, no re-entry cooldown after a normal exit: once an asset
is cheap again (z ≤ −1.0) it buys again.

### 3. Drawdown guard (score protection)

Score is final BTC × (1 − worst drawdown), so a drawdown costs as much as
the same-sized loss in final BTC. If total equity falls **1.5% below its
peak**, the bot flattens every position (sell 100% per asset as its line
arrives), then pauses new buys for **48 steps (12h)** and re-baselines the
peak to current equity, so one bad episode cannot compound and the bot can
still trade the rest of the window.

### 4. Why this instead of v1's EMA trend

v1 (slow EMA trend, 25% per asset, 7 trades) scored 1.0215 on the practice
window, but its edge is thin: across 9 stress windows (full practice
window, its two halves, the window played backwards as a bear market, and
5 block-bootstrap shuffles) it averages 0.914 and falls to 0.739
worst-case. The EMA trend only catches the end-of-window rally; everywhere
else it is roughly flat. The cross-sectional signal is a family effect, not
one tuned point: z-buy −0.75 to −1.25, window 36 to 80, buy 75–100%, exit z
0 to 1 all score 1.044–1.074 on the practice window with stress averages
0.96–1.01. v2 (this bot) scores 1.0742 on the practice window (final 1.1121
BTC, worst drawdown 3.41%, 3 trades), averages 1.008 across the 9 stress
windows, and never falls below 0.909 on them. The house baselines on the
same window: hold 1.000000 (0 trades, takes no prize), momentum 0.620892
(440 trades).

### 5. What it does not do

- No randomness, no wall clock, no network, no environment. Every decision
  is a pure function of the candle lines, so two runs on the same data give
  the same action log.
- No hardcoded price schedule, no practice-window dates, no lookahead: the
  signal is computed only from closes already received.
