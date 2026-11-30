-- MANUAL ROLLBACK ONLY. Review and take a database backup first.
-- Removes only the V1 trade-learning layer; does not alter paper_trades,
-- trade_candidates, market_analysis, market_snapshots, scanner functions, or 2R.
begin;
drop trigger if exists trg_capture_v1_trade_learning on public.paper_trades;
drop trigger if exists trg_capture_v1_trade_learning_outcome on public.paper_trades;
drop function if exists private.capture_v1_trade_learning();
drop function if exists public.run_v1_filter_experiment(text,text,numeric,numeric,numeric,boolean);
drop function if exists private.evaluate_v1_filter_experiment(text,text,numeric,numeric,numeric,boolean);
drop view if exists public.trade_learning_performance;
drop table if exists public.strategy_experiments;
drop table if exists public.strategy_control;
drop table if exists public.trade_learning_snapshots;
commit;
