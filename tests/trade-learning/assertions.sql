-- Smoke tests for isolated migration. Fail fast with explicit assertions.
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='trg_capture_v1_trade_learning') then raise exception 'insert trigger absent'; end if;
 if not exists(select 1 from pg_trigger where tgname='trg_capture_v1_trade_learning_outcome') then raise exception 'outcome trigger absent'; end if;
end $$;
insert into public.trade_candidates(id,scan_id,symbol,side,score,reasons)
values(1001,'00000000-0000-0000-0000-000000000001','BTCUSDT','LONG',85,'["momentum","pullback"]');
insert into public.market_analysis(scan_id,symbol,timeframe_data,orderbook_imbalance,spread_bps,
 open_interest_change_pct,taker_buy_sell_ratio,trend_alignment,data_quality,signal_score)
values('00000000-0000-0000-0000-000000000001','BTCUSDT',
 '{"15m":{"atr14":10,"close":1000}}',0.2,10.0,0.0,0.8,'BULLISH','ok',80);
insert into public.market_snapshots(scan_id,symbol,quote_volume,funding_rate,open_interest,long_short_ratio,price_change_pct)
values('00000000-0000-0000-0000-000000000001','BTCUSDT',100000,0.001,200,1.1,2);
insert into public.paper_trades(id,source_candidate_id,scan_id,symbol,side,score,entry_price,stop_loss,
 take_profit,risk_reward,signal_created_at,status)
values('00000000-0000-0000-0000-000000000011',1001,'00000000-0000-0000-0000-000000000001','BTCUSDT','LONG',85,100,98,104,2,now(),'OPEN');
do $$ begin
 if (select count(*) from public.trade_learning_snapshots)!=301 then raise exception 'historical backfill plus live snapshot count mismatch'; end if;
 if (select setup_key from public.trade_learning_snapshots where paper_trade_id='00000000-0000-0000-0000-000000000011') <> 'mtf_pullback_momentum' then raise exception 'setup inference incorrect'; end if;
end $$;
update public.paper_trades set status='WIN',exit_price=104,exit_at=now(),exit_reason='TP',realized_r=2,simulated_pnl_usd=2,duration_seconds=300
where id='00000000-0000-0000-0000-000000000011';
do $$ begin
 if (select outcome_status from public.trade_learning_snapshots where paper_trade_id='00000000-0000-0000-0000-000000000011') <> 'WIN' then raise exception 'outcome sync failed'; end if;
end $$;
-- Backfill and idempotency are covered by migration's own insert, then verify table uniqueness.
do $$ begin
 if (select count(*) from public.trade_learning_snapshots) <> 301 then raise exception 'snapshot duplicate or missing'; end if;
 if (select auto_promotion_enabled from public.strategy_control limit 1) is distinct from false then raise exception 'auto promotion must remain disabled'; end if;
 if (select active_strategy_version from public.strategy_control limit 1) <> 'v1_baseline_2r' then raise exception 'baseline version altered'; end if;
 if (select active_parameters->>'risk_reward' from public.strategy_control limit 1) <> '2' then raise exception '2R baseline altered'; end if;
end $$;

-- Verify no client role can mutate learning data or run experiment evaluation.
do $$ begin
 if has_table_privilege('anon','public.trade_learning_snapshots','INSERT')
   or has_table_privilege('anon','public.trade_learning_snapshots','UPDATE')
   or has_table_privilege('anon','public.trade_learning_snapshots','DELETE')
   or has_table_privilege('authenticated','public.trade_learning_snapshots','INSERT')
   or has_table_privilege('authenticated','public.trade_learning_snapshots','UPDATE')
   or has_table_privilege('authenticated','public.trade_learning_snapshots','DELETE')
 then raise exception 'client role has learning snapshot write privileges'; end if;
 if has_table_privilege('anon','public.strategy_experiments','SELECT')
   or has_table_privilege('authenticated','public.strategy_experiments','SELECT')
 then raise exception 'client role can read private experiment records'; end if;
 if has_table_privilege('anon','public.strategy_control','SELECT')
   or has_table_privilege('authenticated','public.strategy_control','SELECT')
 then raise exception 'client role can read strategy control'; end if;
 if has_function_privilege('anon','public.run_v1_filter_experiment(text,text,numeric,numeric,numeric,boolean)','EXECUTE')
   or has_function_privilege('authenticated','public.run_v1_filter_experiment(text,text,numeric,numeric,numeric,boolean)','EXECUTE')
 then raise exception 'client role can execute experiment evaluator'; end if;
 if not has_function_privilege('service_role','public.run_v1_filter_experiment(text,text,numeric,numeric,numeric,boolean)','EXECUTE')
 then raise exception 'service_role cannot execute experiment evaluator'; end if;
end $$;

-- Verify evaluator handles insufficient samples safely and never promotes automatically.
set role service_role;
select public.run_v1_filter_experiment('ci_insufficient_sample','CI test: no eligible historical sample',-1,999,999,true);
reset role;
do $$ begin
 if not exists(select 1 from public.strategy_experiments
   where experiment_name='ci_insufficient_sample' and status='rejected'
     and promotion_eligible=false and auto_promoted=false)
 then raise exception 'insufficient-sample experiment was not safely rejected'; end if;
 if (select auto_promotion_enabled from public.strategy_control limit 1) is distinct from false
 then raise exception 'automatic promotion unexpectedly enabled'; end if;
end $$;

-- Verify client roles cannot write through table grants (catalog-level privilege check above)
-- and that snapshot rows remain unique per paper trade.
do $$ begin
 if exists(select paper_trade_id from public.trade_learning_snapshots group by paper_trade_id having count(*)>1)
 then raise exception 'duplicate snapshot key'; end if;
end $$;

-- Re-running the historical insert portion must be idempotent.
insert into public.trade_learning_snapshots (
 paper_trade_id,source_candidate_id,scan_id,symbol,side,setup_key,signal_created_at
)
select id,source_candidate_id,scan_id,symbol,side,'backfill_recheck',signal_created_at
from public.paper_trades
on conflict(paper_trade_id) do nothing;
do $$ begin
 if (select count(*) from public.trade_learning_snapshots)<>301 then
   raise exception 'backfill rerun created duplicate rows'; end if;
end $$;

-- The chronological dataset has sufficient samples in each split and a candidate
-- with better average R and finite profit factor; verify acceptance remains advisory only.
set role service_role;
select public.run_v1_filter_experiment(
 'ci_candidate_beats_baseline',
 'Synthetic deterministic CI dataset tests chronological train/validation/holdout gates',
 2.0,0.1,0.0,false
);
reset role;
do $$ begin
 if not exists(select 1 from public.strategy_experiments
   where experiment_name='ci_candidate_beats_baseline'
     and status='passed' and promotion_eligible=true
     and auto_promoted=false
     and (metrics @> '[{"variant":"candidate","split":"train_60","trades":108}]'::jsonb
       or metrics @> '[{"variant":"candidate","split":"train_60","trades":107}]'::jsonb))
 then raise exception 'adequately sampled candidate experiment did not pass validation'; end if;
 if (select auto_promotion_enabled from public.strategy_control limit 1) is distinct from false
 then raise exception 'evaluation enabled automatic promotion'; end if;
 if (select active_parameters->>'risk_reward' from public.strategy_control limit 1) <> '2'
 then raise exception 'experiment changed 2R production baseline'; end if;
end $$;
