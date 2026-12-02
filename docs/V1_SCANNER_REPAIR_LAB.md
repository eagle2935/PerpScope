# PerpScope V1 Scanner Repair Lab

## Safety boundary
- This branch is isolated: `v1-scanner-repair-lab`.
- Production Edge Function remains version 11; no production deployment or database mutation is part of this work.
- Preserve V1's 2R take-profit, ATR-based stop model, paper-only execution, conservative same-candle TP/SL handling, and historical records.
- No auto-promotion and no real exchange orders.

## Confirmed defects in deployed scanner
1. SHORT open-interest confirmation is currently identical to LONG confirmation: both only require OI growth >= 0.15%. OI growth alone is not directional.
2. A new candidate row is generated on every scan. Paper-trade idempotency is only by `source_candidate_id`, so the same unchanged 5m setup can open another paper trade on the next scan.
3. The scanner does not store a stable 5m trigger-candle identity for directional candidates.
4. WATCH candidates are stored as ordinary candidate rows but are not followed forward to measure whether their hypothetical setup would reach 2R or stop first.
5. Paper outcomes currently record gross +2R/-1R only. Fees, slippage, and funding are not deducted from results.
6. The deployed function (v11) and GitHub `main` are different: production imports a separate `risk-model.ts`; main's function source does not. The lab must use the deployed v11 source as its behavioral baseline, not silently replace it with the older main version.

## Production baseline snapshot (read-only, 14-day cohort)
- 786 paper trades were created in the last 14 days.
- Of those, 272 were wins and 496 losses (35.4% win rate among resolved trades in that cohort); 18 trades were open at query time.
- All-time resolved HIGH-confidence rows grouped by side showed 565 LONG trades at 34.9% wins and 213 SHORT trades at 35.2% wins. This is not a clean walk-forward benchmark and must not be interpreted as proof of edge.
- 1,324,800 candidate rows were generated in 14 days, of which 1,324,014 were WATCH rows; 368,420 market-analysis rows were generated, of which 367,634 were WATCH.
- This volume makes WATCH tracking selective and compact; do not create a large per-minute duplicate history table.

## V1 repair design
### A. Signal freshness and duplicate protection
- Define a stable setup key from symbol, side, latest *closed* 5m candle open time, and normalized setup parameters (entry/stop/target rounded to instrument tick size).
- Do not create another paper trade for an already-seen setup key.
- Also reject a new paper entry when the same symbol and side already has an OPEN paper trade. Do not close, edit, or delete existing trades.
- Record the trigger candle timestamp and signal key for auditability.
- Use a database uniqueness constraint as the final concurrency-safe guard; application-only checks are insufficient for overlapping scheduled invocations.

### B. Directional confirmation
- Derive price direction from the last two fully closed 5m candles, not the live ticker alone.
- LONG requires aligned higher-timeframe trend, positive 5m momentum/price confirmation, buyer taker dominance, supportive book imbalance, and OI behavior consistent with new participation.
- SHORT requires the symmetric bearish conditions: negative 5m price/momentum, seller taker dominance, negative book imbalance, and OI behavior consistent with new participation.
- Rising OI without directional price/taker confirmation is neutral, not a LONG/SHORT vote.
- Falling OI is treated as position reduction/unwinding; it cannot independently confirm a fresh directional entry.
- Missing required inputs must remain WATCH, with explicit reasons; never coerce missing values to a passing value.

### C. Net paper economics
- Preserve planned gross target at exactly 2R.
- Add explicit, configurable assumptions for entry/exit taker fees and slippage, and calculate funding from actual funding-rate observations at funding settlement timestamps when available.
- Store gross R, fee cost, slippage cost, funding cost, net PnL, and net R separately.
- If historical funding data is unavailable, mark funding as unavailable and show the conservative fallback assumption; do not silently report zero funding as observed fact.
- Keep gross outcomes for comparability, but judge the strategy on net outcomes.

### D. WATCH outcome tracking
- Track only promising WATCH rows (near-pass score and enough data to define a valid ATR stop/2R target), not every WATCH row.
- Store one record per symbol + side + closed 5m trigger candle; update its outcome from subsequent closed 1m candles.
- Resolve TP/SL using the same conservative rule as trades (both touched in one candle => LOSS).
- Store WATCH outcome separately from paper trades; WATCH never becomes an executed trade retroactively.
- Add expiry/max-hold handling and explicit unresolved status.

### E. Chronological comparison
- Freeze a baseline cohort and evaluate baseline and repaired rules over identical chronological periods.
- Use only data available at each signal timestamp; no future candles or future-derived features.
- Split chronologically into development and out-of-sample periods; do not random-shuffle.
- Report trade count, win rate, gross expectancy, net expectancy, drawdown, average holding time, cost drag, and missed-WATCH hit rate by side/setup/symbol.
- Keep the 2R target fixed. Do not tune thresholds on the out-of-sample period.

## Implementation review status (2026-12-02)

The first integration pass is **not release-ready**. In particular:
- The setup key currently uses symbol/side/candle/trend plus a zero entry bucket; the planned normalized entry/stop/target identity is not implemented.
- There is no atomic active-trade guard for a symbol/side.
- WATCH tracking currently has no max-hold/expiry path.
- Funding fetch failures are treated as an empty funding-rate array in the resolver; that incorrectly implies zero funding instead of an unavailable cost. This must be fixed before any net-performance claims.
- The candidate persistence schema and paper-trade table constraints still need a disposable-database integration test.
- The branch now has a Deno GitHub Actions workflow and a successful run, but that is only unit tests plus static type-check, not a database integration test.

See [V1_SCANNER_REPAIR_REPLAY.md](./V1_SCANNER_REPAIR_REPLAY.md) for the sampled-price chronological diagnostic. Its later holdout showed no material improvement and is not an execution-grade backtest.

## Acceptance gates before any production proposal
1. Unit tests for setup-key stability, candle-close boundaries, LONG/SHORT symmetry, missing-data rejection, cost arithmetic, funding settlement counting, and same-candle TP/SL.
2. Database tests prove duplicate key and active-trade guards remain safe under concurrent insert attempts.
3. Historical replay demonstrates no look-ahead and exact baseline reproduction before comparing the repaired rules.
4. Report gross and net results side by side; no claim of improvement unless out-of-sample net expectancy improves without unacceptable drawdown or sample-size collapse.
5. Production deployment requires a separate explicit approval after review.