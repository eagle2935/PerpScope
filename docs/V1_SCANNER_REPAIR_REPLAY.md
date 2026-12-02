# V1 scanner repair — chronological diagnostic report

**Decision: DO NOT DEPLOY YET.** The repaired directional filter does not demonstrate robust out-of-sample improvement. This replay is a screening diagnostic, not an execution-grade backtest.

## Validation completed

- GitHub Actions run **46822872486** completed successfully.
- Deno unit tests passed.
- Deno type-check of the Edge Function passed.
- Production Edge Function remains V11; no deployment was performed.
- No production migration was applied and no historical rows were changed.

## Data coverage

Read-only inspection of production tables found:
- 390,400 market-analysis rows from 2026-11-14 through 2026-12-02.
- OI values were present on 390,395 rows and taker ratio on all 390,400.
- Stored 5m indicator JSON did not include a 5m priceChangePct field.
- 1,413,360 market-snapshot rows were available for 206 symbols over the same period.

Because historical 1m OHLC candles and historical funding settlements were not stored in the project database, the comparison uses sampled market-snapshot last_price observations to estimate threshold hits. It cannot see intraminute highs/lows and cannot calculate historical funding cost reliably.

## Method

- Baseline cohort: historical V11 LONG/SHORT candidates, deduplicated to one candidate per symbol, side and UTC 5-minute time bucket.
- Repaired cohort: the same candidates with additional OI expansion, taker-flow alignment, 5-minute price-change direction (approximated using snapshots), MACD histogram direction and RSI confirmation.
- Both cohorts use the same entry, stop and target recorded at signal time; the 2R target is unchanged.
- Outcome: first sampled price observation to cross TP or SL within 24 hours. Unresolved signals are excluded from win-rate and expectancy averages.
- Both cohorts use the same assumed trading costs: 0.05% taker fee per side and a round-trip slippage cost equal to the recorded entry spread. Funding is excluded because historical settlement observations are not complete in this dataset.
- Chronological split: earlier period before 2026-11-26; later holdout from 2026-11-26 onward. Thresholds were not tuned on the holdout.

## Results

### Entire observed period

| Cohort | Signals | Resolved | Wins | Losses | Win rate | Avg gross R | Avg net R (fees + spread, funding excluded) |
|---|---:|---:|---:|---:|---:|---:|---:|
| V11 baseline | 539 | 524 | 189 | 335 | 36.07% | +0.0821R | +0.0008R |
| Direction-filtered | 265 | 256 | 93 | 163 | 36.33% | +0.0898R | +0.0133R |

The repaired filter reduces the sample by about half but improves full-period average net expectancy by only 0.0125R. This is not a meaningful deployment case, particularly because funding is excluded and price hits are snapshot approximations.

### Chronological holdout

| Cohort | Period | Signals | Resolved | Wins | Losses | Win rate | Avg net R (fees + spread, funding excluded) |
|---|---|---:|---:|---:|---:|---:|---:|
| V11 baseline | Earlier | 352 | 347 | 163 | 184 | 46.97% | +0.3376R |
| Direction-filtered | Earlier | 164 | 160 | 79 | 81 | 49.38% | +0.4165R |
| V11 baseline | Holdout | 187 | 177 | 26 | 151 | 14.69% | -0.6596R |
| Direction-filtered | Holdout | 101 | 96 | 14 | 82 | 14.58% | -0.6588R |

The repaired filter did not improve holdout win rate or net expectancy. Both cohorts deteriorated sharply in the later period. The repaired cohort also had only 96 resolved holdout observations, so the sample remains limited.

## Outstanding production gates

1. Replace sampled-price replay with exact historical 1m OHLC replay and conservative same-candle TP/SL handling.
2. Replay actual historical funding settlements and mark funding as unavailable rather than silently assuming zero when data is missing.
3. Validate the additive migration against a disposable Postgres/Supabase database before applying it to production.
4. Add concurrency tests for duplicate setup insertion and active-trade protection.
5. Add an Edge Function integration test that exercises database reads/writes against a disposable schema.
6. Add explicit expiry/max-hold handling for WATCH observations and verify the dashboard's treatment of net versus gross results.
7. Review strategy and data-quality issues before any new out-of-sample test; do not tune against the holdout above.

## Deployment decision

**Keep production on V11.** The branch is a repair lab, not a release candidate. Do not merge PR #2 or apply its migration to production based on these results. Keep paper-only operation, the 2R target, existing records, no auto-promotion and no real orders.
