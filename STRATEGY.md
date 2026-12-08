# STRATEGY.md — BTC Ledger bot v3

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1.0 BTC of paper money. It answers every candle line with `hold`, `buy`
or `sell` (whole percent of total holdings, 20–100), and mirrors its own
ledger exactly — BTC balance, positions, pending orders — so it always
knows total holdings E and never asks for more BTC than it has.

### 1. Cross-sectional mean-reversion signal (kept from v2)

Per step, for every asset, the bot takes the log of its price relative to
the mean log price of the other two assets and z-scores that relative log
price over the last **64 steps (16h)**. The relatively cheapest asset
(z ≤ **−1.0**, and the minimum of the three) is the only buy candidate, and
only when nothing else is held. The position is sold 100% when the
relative cheapness is gone (z ≥ **+0.5**).

Lines of one step arrive ETH, SOL, RAY; the z-score needs all three closes
of the step, so on the ETH and SOL lines the missing closes make the
z-scores NaN and every comparison false — a deliberate hold. Only the RAY
line sees the complete cross-section and can act. Causal, lockstep-legal,
no lookahead, no hardcoded schedule.

### 2. What v3 changes vs v2

- **Scale-in sizing.** v2 bought 100% of holdings at z ≤ −1.0. v3 buys
  **50%**, and adds the other **50%** only if the asset gets relatively
  cheaper still (**z ≤ −1.25**) while held. Averaging into deepening
  relative cheapness beat committing everything at the first threshold on
  the stress windows, and half the capital stays in BTC when the signal
  does not deepen.
- **Drawdown guard 2.5% (was 1.5%).** Score is final BTC × (1 − worst
  drawdown). The 1.5% guard flattened into ordinary noise and then sat
  out 48 steps (12h) of the recovery. At 2.5% it still caps a bad
  episode without whipsawing; guard values 2.0–2.75% all beat 1.5% on
  the stress windows, while 3%+ starts costing on the practice window.
  After flattening, buys pause 48 steps and the equity peak re-baselines.
- **Volatility gate.** A new entry is skipped when the asset's own
  realized volatility (RMS of the last 24 log returns) exceeds **0.9%
  per 15-minute candle** — in that regime the 0.3%-per-side fee and the
  drawdown term dominate the mean-reversion edge. Gates from 0.7% to
  1.2% behave alike; 0.9% is the middle of the plateau.

### 3. Evidence

Practice window (kit grade-local): v3 scores **1.0778 BTC** (final
1.1157, worst drawdown 3.40%, 5 trades) vs v2's 1.0742 (final 1.1121,
DD 3.41%, 3 trades) and v1's 1.0215. House baselines: hold 1.000000
(0 trades, no prize), momentum 0.620892 (440 trades).

Stress windows (full practice window, its two halves, the window played
backwards, 5 block-bootstrap shuffles): v3 averages **1.034**, worst
**1.000**; v2 averages 1.008, worst 0.909. Over 60 further
block-bootstrap windows (block sizes 6/12/24 steps, 20 seeds each) v3
averages **1.047** (median 1.031, 10th percentile 0.991) against v2's
0.988 (median 0.962, p10 0.876), winning 46 of 60 paired windows. The
improvements are family effects across plateaus, not single tuned points.

Families tested and rejected for v3 (all causal, same harness replay):
lagged cross-section trading all three assets, RSI and own-price-z mean
reversion, lead-lag catch-up, wick fade, robust/EWMA/ensemble z-scores,
conviction sizing, stop-loss/trailing/take-profit/partial-TP exits on
the v2 base, max-hold and exit-cooldown variants — none beat v2 on
practice score, stress average and stress worst-case together.

### 4. What it does not do

- No randomness, no wall clock, no network, no environment. Every
  decision is a pure function of the candle lines.
- No hardcoded price schedule, no practice-window dates, no lookahead:
  the signal uses only closes already received.
