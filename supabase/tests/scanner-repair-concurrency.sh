#!/usr/bin/env bash
set -euo pipefail
scan_id="$(psql -q -v ON_ERROR_STOP=1 -Atc "insert into public.scan_runs(status) values ('running') returning id")"
psql -v ON_ERROR_STOP=1 -c "insert into public.trade_candidates(id,scan_id,symbol,side,score,entry_price,stop_loss,take_profit,risk_reward) values (910001,'$scan_id','RACEUSDT','LONG',90,100,99,102,2),(910002,'$scan_id','RACEUSDT','LONG',90,100,99,102,2)"
payload_a="{\"source_candidate_id\":910001,\"scan_id\":\"$scan_id\",\"symbol\":\"RACEUSDT\",\"side\":\"LONG\",\"setup_identity_key\":\"RACEUSDT:LONG:A\",\"fee_rate_per_side\":0.0005,\"score\":90,\"confidence_label\":\"HIGH\",\"entry_price\":100,\"simulated_account_usd\":200,\"simulated_risk_usd\":2,\"simulated_position_usd\":200,\"stop_loss\":99,\"take_profit\":102,\"risk_reward\":2,\"signal_created_at\":\"2026-12-02T00:00:00Z\",\"last_checked_at\":\"2026-12-02T00:00:00Z\"}"
payload_b="${payload_a/910001/910002}"
payload_b="${payload_b/RACEUSDT:LONG:A/RACEUSDT:LONG:B}"
psql -v ON_ERROR_STOP=1 -Atc "select public.try_create_scanner_paper_trade('$payload_a'::jsonb)" > /tmp/race-a.out &
pid_a=$!
psql -v ON_ERROR_STOP=1 -Atc "select public.try_create_scanner_paper_trade('$payload_b'::jsonb)" > /tmp/race-b.out &
pid_b=$!
wait "$pid_a"
wait "$pid_b"
count="$(psql -v ON_ERROR_STOP=1 -Atc "select count(*) from public.paper_trades where symbol='RACEUSDT' and side='LONG' and status='OPEN'")"
if [[ "$count" != "1" ]]; then echo "Expected exactly one concurrent open trade, got $count"; cat /tmp/race-a.out /tmp/race-b.out; exit 1; fi
echo "Concurrent insertion guard passed; one open trade created."
