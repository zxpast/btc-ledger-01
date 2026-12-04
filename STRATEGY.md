# STRATEGY.md — BTC Ledger bot: regime-gated dip + momentum rider

## What the bot does

One position per asset (ETH, SOL, RAY, each quoted in BTC). Two entry legs,
both behind a 96-bar (24 h) trend gate. The gate is the survival device: the
bot only holds an asset while its 96-bar return against BTC is positive, so
in a falling final it sits mostly in BTC instead of riding the assets down.

- **Dip leg.** 32-bar return below −2% while the 96-bar trend is positive →
  buy 20% of total holdings; sell 100% at +1.5% above the entry close.
- **Momentum leg.** 96-bar return above +1% → buy 20%; sell 100% when the
  96-bar return turns negative.
- **Hard exit (both legs).** 96-bar return below −0.5% → sell 100%.
- **Cooldown.** 4 steps after a sell before the same asset may be bought
  again, so one whipsaw cannot re-enter immediately.
- **Sizing.** 20% of total holdings per asset, at most ~60% invested. The
  score is final BTC × (1 − worst drawdown), so drawdown is multiplied
  against the final balance: small sizing caps the drawdown term while the
  trend legs still capture most of a sustained move.

## Why this shape (evidence, not vibes)

- **The kit's momentum baseline is a trap.** Its 1-bar momentum rule
  (buy 20% on an up candle, sell 100% on a down candle) scores **0.619**
  on the practice window (final 0.787 BTC, drawdown 21.3%, 442 trades):
  at a 0.3% fee per trade with fills at the next candle's open, every
  1-bar flip is a guaranteed loss. High-frequency entries were rejected
  outright; the bot trades rarely (13 filled trades on the 288-step
  practice window).
- **Buy-and-hold wins only one regime.** Holding ETH 100% scores 1.069
  on the practice window (alts rose +7% to +9.6% vs BTC over 1–4 Dec) but
  0.817 on the practice window with returns inverted (a falling-regime
  proxy). A bot that cannot tell the regimes apart is a coin flip on the
  unseen final window (11–14 Dec). The 96-bar gate is what separates the
  two: it keeps the bot flat when the trend is down.
- **Dip-buying alone does not survive either.** A pure dip leg
  (−2% / +1.5%) scores 1.009 on practice but 0.916 inverted and trades as
  rarely as twice per window — too close to the minimum-trade bar for
  comfort. The momentum leg is what keeps the bot invested through a
  sustained rise and guarantees trading activity in every regime tested.
- **Selection was validated out-of-sample, not fitted to practice.**
  Candidates were scored on the practice window, its two halves, the
  inverted practice window, and 15 synthetic GBM windows with matched
  per-asset volatility and correlation (drift +8% / 0% / −8% over 72 h),
  then the winner was re-checked on 25 fresh GBM seeds it was never
  selected on. The shipped rule: practice score **1.0092** (final
  1.0276 BTC, drawdown 1.79%, 13 trades), fresh-seed GBM mean 0.973,
  worst fresh case 0.936, minimum 6 trades in any tested window. The
  nearest rivals (pure 96-bar momentum at 20%) were worse on both the
  fresh mean (0.970–0.973) and the fresh worst case (0.923–0.924).
- **What it gives up, honestly.** In a strongly rising final, a
  buy-and-hold bot scores up to ~1.12 while this bot scores ~1.00–1.03:
  the gate enters late (it needs 24 h of history) and 20% sizing caps the
  upside. That is the deliberate price of surviving a falling final, where
  buy-and-hold scores ~0.82 and this bot ~0.96. The pot pays 3 places;
  a bot that is never last has a better claim on them than a bot that is
  first in one regime and last in the other.

## How it decides, mechanically

- Prices are compared as exact `BigInt` integers in basis points
  (denominator 10_000); no float ever touches a price, no randomness, no
  clock, no network, no environment reads. Two runs give identical
  decisions.
- Fill tracking: an order decided on an asset's line fills at the open of
  that asset's next candle. When the asset's next line closes exactly one
  step (15 minutes) after the order's line, the order filled; when the
  next line is later, the asset had no candle at the next step and the
  order was rejected. That is the only fill information the protocol
  gives, and all this bot needs to know whether it holds the asset.
- Every input line is answered with exactly one decision line before the
  next line is read; unparseable lines are answered `hold`.

## Parameters (all in `main.ts`, all in basis points or bars)

| Parameter | Value | Role |
|---|---|---|
| Long lookback | 96 bars (24 h) | trend gate + momentum leg |
| Dip lookback | 32 bars (8 h) | dip-leg pullback window |
| Dip threshold | −2% over 32 bars | dip-leg entry |
| Dip target | +1.5% vs entry close | dip-leg exit |
| Momentum entry | +1% over 96 bars | momentum-leg entry |
| Momentum exit | 96-bar return < 0 | momentum-leg exit |
| Hard exit | 96-bar return < −0.5% | exit for both legs |
| Cooldown | 4 steps | re-entry delay after a sell |
| Buy size | 20% of total holdings | per-asset entry |
| Sell size | 100% | always closes the whole position |
| Entry cutoff | no new buys from step 272 | positions opened in the last 16 steps cannot reach a target before the forced closing sale |
