do $$ begin
 if to_regclass('public.trade_learning_snapshots') is not null then raise exception 'snapshot table remains after rollback'; end if;
 if to_regclass('public.strategy_experiments') is not null then raise exception 'experiment table remains after rollback'; end if;
 if to_regclass('public.strategy_control') is not null then raise exception 'strategy control remains after rollback'; end if;
 if to_regclass('public.trade_learning_performance') is not null then raise exception 'performance view remains after rollback'; end if;
 if to_regclass('public.paper_trades') is null then raise exception 'paper_trades was removed'; end if;
 if to_regclass('public.trade_candidates') is null then raise exception 'trade_candidates was removed'; end if;
 if to_regclass('public.market_analysis') is null then raise exception 'market_analysis was removed'; end if;
 if to_regclass('public.market_snapshots') is null then raise exception 'market_snapshots was removed'; end if;
 if exists(select 1 from pg_trigger where tgrelid='public.paper_trades'::regclass and tgname like 'trg_capture_v1_trade_learning%') then
   raise exception 'learning trigger remains after rollback'; end if;
end $$;
