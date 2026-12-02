-- Disposable database integration checks. Run only in the CI throwaway database.
do $$
declare v_scan uuid; v_candidate bigint; v_payload jsonb; v_result boolean;
begin
 insert into public.scan_runs(status) values('running') returning id into v_scan;
 insert into public.trade_candidates(scan_id,symbol,side,score,entry_price,stop_loss,take_profit,risk_reward,validation_status)
 values(v_scan,'TESTUSDT','LONG',90,100,99,102,2,'RISK_CHECKED_NOT_EXECUTED') returning id into v_candidate;
 v_payload:=jsonb_build_object('source_candidate_id',v_candidate,'scan_id',v_scan,'symbol','TESTUSDT','side','LONG','setup_identity_key','TESTUSDT:LONG:1','entry_spread_bps',1,'fee_rate_per_side',0.0005,'score',90,'confidence_label','HIGH','entry_price',100,'simulated_account_usd',200,'simulated_risk_usd',2,'simulated_position_usd',200,'stop_loss',99,'take_profit',102,'risk_reward',2,'signal_created_at',now(),'last_checked_at',now());
 select public.try_create_scanner_paper_trade(v_payload) into v_result;
 if not v_result then raise exception 'first insert should succeed'; end if;
 select public.try_create_scanner_paper_trade(v_payload) into v_result;
 if v_result then raise exception 'duplicate setup key must be rejected'; end if;
 update public.paper_trades set status='LOSS' where setup_identity_key='TESTUSDT:LONG:1';
 insert into public.trade_candidates(scan_id,symbol,side,score,entry_price,stop_loss,take_profit,risk_reward,validation_status)
 values(v_scan,'TESTUSDT','LONG',90,100,99,102,2,'RISK_CHECKED_NOT_EXECUTED') returning id into v_candidate;
 v_payload:=jsonb_set(v_payload,'{source_candidate_id}',to_jsonb(v_candidate));
 v_payload:=jsonb_set(v_payload,'{setup_identity_key}','"TESTUSDT:LONG:2"');
 select public.try_create_scanner_paper_trade(v_payload) into v_result;
 if not v_result then raise exception 'new setup after closed trade should succeed'; end if;
 if (select count(*) from public.paper_trades where symbol='TESTUSDT' and side='LONG' and status='OPEN')<>1 then raise exception 'active trade guard failed'; end if;
end $$;
