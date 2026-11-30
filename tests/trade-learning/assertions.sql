-- Smoke tests for isolated migration. Fail fast with explicit assertions.
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='trg_capture_v1_trade_learning') then raise exception 'insert trigger absent'; end if;
 if not exists(select 1 from pg_trigger where tgname='trg_capture_v1_trade_learning_outcome') then raise exception 'outcome trigger absent'; end if;
end $$;
insert into public.trade_candidates(id,scan_id,symbol,side,score,reasons)
values(1,'00000000-0000-0000-0000-000000000001','BTCUSDT','LONG',85,'["momentum","pullback"]');
insert into public.market_analysis(scan_id,symbol,timeframe_data,orderbook_imbalance,spread_bps,
 open_interest_change_pct,taker_buy_sell_ratio,trend_alignment,data_quality,signal_score)
values('00000000-0000-0000-0000-000000000001','BTCUSDT',
 '{"15m":{"atr14":10,"close":1000}}',0.2,1.0,0.3,1.2,'BULLISH','ok',80);
insert into public.market_snapshots(scan_id,symbol,quote_volume,funding_rate,open_interest,long_short_ratio,price_change_pct)
values('00000000-0000-0000-0000-000000000001','BTCUSDT',100000,0.001,200,1.1,2);
insert into public.paper_trades(id,source_candidate_id,scan_id,symbol,side,score,entry_price,stop_loss,
 take_profit,risk_reward,signal_created_at,status)
values('00000000-0000-0000-0000-000000000011',1,'00000000-0000-0000-0000-000000000001','BTCUSDT','LONG',85,100,98,104,2,now(),'OPEN');
do $$ begin
 if (select count(*) from public.trade_learning_snapshots)!=1 then raise exception 'entry snapshot not captured'; end if;
 if (select setup_key from public.trade_learning_snapshots limit 1) <> 'mtf_pullback_momentum' then raise exception 'setup inference incorrect'; end if;
end $$;
update public.paper_trades set status='WIN',exit_price=104,exit_at=now(),exit_reason='TP',realized_r=2,simulated_pnl_usd=2,duration_seconds=300
where id='00000000-0000-0000-0000-000000000011';
do $$ begin
 if (select outcome_status from public.trade_learning_snapshots where paper_trade_id='00000000-0000-0000-0000-000000000011') <> 'WIN' then raise exception 'outcome sync failed'; end if;
end $$;
-- Backfill and idempotency are covered by migration's own insert, then verify table uniqueness.
do $$ begin
 if (select count(*) from public.trade_learning_snapshots) <> 1 then raise exception 'snapshot duplicate or missing'; end if;
 if (select auto_promotion_enabled from public.strategy_control limit 1) is distinct from false then raise exception 'auto promotion must remain disabled'; end if;
 if (select active_strategy_version from public.strategy_control limit 1) <> 'v1_baseline_2r' then raise exception 'baseline version altered'; end if;
 if (select active_parameters->>'risk_reward' from public.strategy_control limit 1) <> '2' then raise exception '2R baseline altered'; end if;
end $$;
