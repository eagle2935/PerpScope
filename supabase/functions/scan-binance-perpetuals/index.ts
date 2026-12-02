import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.0";
import { riskSetup } from "./risk-model.ts";
import { confirmDirection, makeSetupKey, calculateNetResult, resolveFunding, evaluatePath, watchExpiry } from "./repair-model.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
const BASE = "https://fapi.binance.com";

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  for (let i=period;i<values.length;i++) value = values[i]*k + value*(1-k);
  return value;
}
function rsi(values: number[], period=14): number | null {
  if (values.length < period+1) return null;
  let gain=0, loss=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1];if(d>0)gain+=d;else loss-=d;}
  let ag=gain/period, al=loss/period;
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1];ag=(ag*(period-1)+Math.max(d,0))/period;al=(al*(period-1)+Math.max(-d,0))/period;}
  if(al===0)return 100;
  return 100-(100/(1+ag/al));
}
function atr(candles: any[], period=14): number | null {
  if(candles.length < period+1)return null;
  const tr:number[]=[];
  for(let i=1;i<candles.length;i++){const h=Number(candles[i][2]),l=Number(candles[i][3]),pc=Number(candles[i-1][4]);tr.push(Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc)));}
  return tr.slice(-period).reduce((a,b)=>a+b,0)/period;
}
function indicators(raw: any[]) {
  // Ignore the currently forming candle to avoid unstable indicator values.
  const closed = raw.slice(0,-1);
  const closes=closed.map(x=>Number(x[4]));
  const e20=ema(closes,20), e50=ema(closes,50);
  const e12=ema(closes,12), e26=ema(closes,26);
  const macdLine=e12!==null&&e26!==null?e12-e26:null;
  const macdSeries:number[]=[];
  if(closes.length>=35){
    for(let i=25;i<closes.length;i++){const a=ema(closes.slice(0,i+1),12),b=ema(closes.slice(0,i+1),26);if(a!==null&&b!==null)macdSeries.push(a-b);}
  }
  const signal=macdSeries.length?ema(macdSeries,9):null;
  const hist=macdLine!==null&&signal!==null?macdLine-signal:null;
  const last=closes.at(-1)??null;
  const trend=e20!==null&&e50!==null&&last!==null?(last>e20&&e20>e50?"BULLISH":last<e20&&e20<e50?"BEARISH":"NEUTRAL"):"UNAVAILABLE";
  const prior=closes.length>1?closes[closes.length-2]:null;
  const priceChangePct=prior!==null&&prior!==0&&last!==null?(last-prior)/prior*100:null;
  return {close:last,ema20:e20,ema50:e50,rsi14:rsi(closes),macd:macdLine,macd_signal:signal,macd_histogram:hist,atr14:atr(closed),trend,candles:closed.length,priceChangePct};
}
async function get(path:string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(BASE + path, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get("Retry-After") || 0);
        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, Math.min(2500, retryAfter * 1000 || 250 * (2 ** attempt))));
          continue;
        }
      }
      if (!res.ok) throw new Error("Binance " + res.status + " " + path);
      return await res.json();
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200 * (2 ** attempt)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Binance request failed: " + path);
}
async function optional(path:string) {
  try { return await get(path); }
  catch (error) { console.warn("Optional Binance data unavailable", path, error); return null; }
}
// Fetch minute candles in bounded pages. Binance caps each response at 1,000 rows.
async function fetchMinuteCandles(symbol:string,startMs:number,endMs:number,maxPages=12):Promise<any[]|null> {
  let cursor=startMs;
  const all:any[]=[];
  // Process bounded windows. A trade older than the API page budget must still
  // advance through history over successive scans instead of remaining stuck.
  const windowEndMs=Math.min(endMs,startMs+maxPages*1000*60000-1);
  for(let page=0;page<maxPages&&cursor<=windowEndMs;page++){
    const batch=await optional(`/fapi/v1/klines?symbol=${symbol}&interval=1m&startTime=${cursor}&endTime=${windowEndMs}&limit=1000`);
    if(!Array.isArray(batch))return null;
    // An empty or shifted page is not proof of a complete price path.
    if(batch.length===0)return null;
    let previous:number|null=null;
    for(const k of batch){
      const open=Number(k?.[0]),close=Number(k?.[6]);
      if(!Number.isFinite(open)||!Number.isFinite(close)||close<open||open!==cursor||open>endMs)return null;
      if(previous!==null&&open!==previous+60000)return null;
      if(all.length&&open!==Number(all[all.length-1][0])+60000)return null;
      previous=open;
      cursor=open+60000;
    }
    all.push(...batch);
    if(batch.length<1000)break;
    if(page===maxPages-1&&cursor<=windowEndMs)return null;
  }
  // Require continuous coverage through the latest fully closed minute.
  // Otherwise do not advance last_checked_at or infer an outcome/expiry.
  const expectedLastClose=Math.floor(windowEndMs/60000)*60000-1;
  if(!all.length||Number(all[all.length-1][6])<expectedLastClose)return null;
  return all;
}

async function fetchFundingEvents(symbol:string,startMs:number,endMs:number,maxPages=20):Promise<any[]|null> {
  let cursor=startMs;
  const all:any[]=[];
  for(let page=0;page<maxPages;page++){
    const batch=await optional(`/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`);
    if(!Array.isArray(batch))return null;
    if(batch.length===0)return all;
    let previous=-Infinity;
    for(const event of batch){
      const time=Number(event?.fundingTime),rate=Number(event?.fundingRate);
      if(!Number.isFinite(time)||!Number.isFinite(rate)||time<cursor||time>endMs||time<=previous)return null;
      previous=time;
    }
    all.push(...batch);
    if(batch.length<1000)return all;
    cursor=Number(batch[batch.length-1].fundingTime)+1;
    if(page===maxPages-1)return null;
  }
  return all;
}

function orderbook(depth:any) {
  if(!depth?.bids?.length||!depth?.asks?.length)return null;
  const bid=depth.bids.reduce((s:any,x:any)=>s+Number(x[0])*Number(x[1]),0);
  const ask=depth.asks.reduce((s:any,x:any)=>s+Number(x[0])*Number(x[1]),0);
  const bestBid=Number(depth.bids[0][0]),bestAsk=Number(depth.asks[0][0]),mid=(bestBid+bestAsk)/2;
  return {bidUsd:bid,askUsd:ask,imbalance:(bid-ask)/(bid+ask),spreadBps:mid>0?(bestAsk-bestBid)/mid*10000:null};
}



// Paper-trade tracking only: no exchange orders are ever submitted.
async function createPaperTrades(supabase: any, scanId: string) {
  const {data:candidates,error}=await supabase.from("trade_candidates")
    .select("id,scan_id,symbol,side,score,confidence_label,entry_price,stop_loss,take_profit,risk_reward,created_at,setup_identity_key,entry_spread_bps")
    .eq("scan_id",scanId).in("side",["LONG","SHORT"]).not("stop_loss","is",null).not("take_profit","is",null);
  if(error)throw error;
  let created=0;
  for(const c of candidates??[]){
    const entry=Number(c.entry_price),stop=Number(c.stop_loss),target=Number(c.take_profit);
    const rr=Math.abs(target-entry)/Math.abs(entry-stop);
    if(!c.setup_identity_key||!Number.isFinite(entry)||entry<=0||!Number.isFinite(stop)||stop<=0||
      !Number.isFinite(target)||!Number.isFinite(rr)||Math.abs(rr-2)>.01||
      !(c.side==="LONG"?stop<entry&&target>entry:stop>entry&&target<entry)) continue;
    const record={
      source_candidate_id:c.id,scan_id:c.scan_id,symbol:c.symbol,side:c.side,setup_identity_key:c.setup_identity_key,
      entry_spread_bps:c.entry_spread_bps,fee_rate_per_side:Number(Deno.env.get("SCANNER_TAKER_FEE_RATE")??"0.0005"),
      score:c.score,confidence_label:c.confidence_label,entry_price:entry,simulated_account_usd:200,simulated_risk_usd:2,
      simulated_position_usd:Number((2*entry/Math.abs(entry-stop)).toFixed(2)),stop_loss:stop,take_profit:target,
      risk_reward:c.risk_reward,signal_created_at:c.created_at,last_checked_at:c.created_at
    };
    const {data,error:rpcError}=await supabase.rpc("try_create_scanner_paper_trade",{p_trade:record});
    if(rpcError)throw rpcError;
    if(data===true)created++;
  }
  return created;
}

async function updateOpenPaperTrades(supabase: any) {
  const {data:trades,error}=await supabase.from("paper_trades")
    .select("id,symbol,side,entry_price,stop_loss,take_profit,risk_reward,signal_created_at,last_checked_at,simulated_position_usd,simulated_risk_usd,entry_spread_bps,fee_rate_per_side")
    .eq("status","OPEN").order("last_checked_at",{ascending:true}).limit(500);
  if(error)throw error;
  if(!trades?.length)return {checked:0,completed:0,update_failed:0};
  const bySymbol=new Map<string,any[]>();
  for(const t of trades){const a=bySymbol.get(t.symbol)??[];a.push(t);bySymbol.set(t.symbol,a);}
  let checked=0,completed=0,updateFailed=0; const now=Date.now();
  for(const [symbol,group] of bySymbol){
    // Funding history must begin at each trade's original signal time, not
    // last_checked_at (which advances every scan and would omit prior settlements).
    const earliest=Math.min(...group.map((t:any)=>new Date(t.signal_created_at).getTime()));
    const candleStart=Math.floor(Math.min(...group.map((t:any)=>new Date(t.last_checked_at).getTime()))/60000)*60000+60000;
    const [candles,fundingEvents]=await Promise.all([
      fetchMinuteCandles(symbol,candleStart,now),
      fetchFundingEvents(symbol,earliest,now)
    ]);
    if(!Array.isArray(candles)||!candles.length)continue;
    const closed=candles.filter((k:any[])=>Number(k[6])<now);
    for(const trade of group){
      const from=Math.floor(new Date(trade.last_checked_at).getTime()/60000)*60000+60000;
      const relevant=closed.filter((k:any[])=>Number(k[0])>=from); if(!relevant.length)continue;
      let outcome:any=null;
      for(const k of relevant){
        const result=evaluatePath({side:trade.side,high:Number(k[2]),low:Number(k[3]),stop:Number(trade.stop_loss),target:Number(trade.take_profit)});
        if(result){
          const win=result==="WIN",both=(trade.side==="LONG"?Number(k[2])>=Number(trade.take_profit):Number(k[3])<=Number(trade.take_profit))&&
            (trade.side==="LONG"?Number(k[3])<=Number(trade.stop_loss):Number(k[2])>=Number(trade.stop_loss));
          const closeTime=Number(k[6]);
          outcome={status:result,exit_price:win?trade.take_profit:trade.stop_loss,exit_at:new Date(closeTime).toISOString(),
            exit_reason:both?"BOTH_HIT_SAME_CANDLE":win?"TAKE_PROFIT":"STOP_LOSS",
            gross_realized_r:win?Number(trade.risk_reward??2):-1,
            gross_simulated_pnl_usd:Number(((win?Number(trade.risk_reward??2):-1)*Number(trade.simulated_risk_usd??2)).toFixed(2)),
            duration_seconds:Math.max(0,Math.floor((closeTime-new Date(trade.signal_created_at).getTime())/1000)),
            last_checked_at:new Date(closeTime).toISOString(),updated_at:new Date().toISOString()};
          break;
        }
      }
      const last=relevant[relevant.length-1];
      let patch:any=outcome??{last_checked_at:new Date(Number(last[6])).toISOString(),updated_at:new Date().toISOString()};
      if(outcome){
        const startAt=new Date(trade.signal_created_at).getTime(),exitAt=new Date(outcome.exit_at).getTime();
        const f=resolveFunding(fundingEvents,startAt,exitAt);
        const notional=Number(trade.simulated_position_usd??(Number(trade.simulated_risk_usd??2)*Number(trade.entry_price)/Math.abs(Number(trade.entry_price)-Number(trade.stop_loss))));
        const feeRate=Number(trade.fee_rate_per_side??0.0005),slippageBps=Math.max(1,Number(trade.entry_spread_bps??2)/2);
        if(!f.available){
          patch={...outcome,funding_status:"UNAVAILABLE",fees_paid_usd:Number((notional*feeRate*2).toFixed(6)),
            slippage_cost_usd:Number((notional*slippageBps/10000*2).toFixed(6)),funding_paid_usd:null,
            net_realized_r:null,realized_r:null,simulated_pnl_usd:null,net_simulated_pnl_usd:null};
        }else{
          const cost=calculateNetResult({grossR:Number(outcome.gross_realized_r),riskUsd:Number(trade.simulated_risk_usd??2),
            positionNotionalUsd:notional,feeRatePerSide:feeRate,slippageBpsPerSide:slippageBps,fundingRates:f.rates,side:trade.side});
          patch={...outcome,funding_status:"AVAILABLE",fees_paid_usd:Number(cost.feesUsd.toFixed(6)),
            slippage_cost_usd:Number(cost.slippageUsd.toFixed(6)),funding_paid_usd:Number(cost.fundingUsd.toFixed(6)),
            net_realized_r:Number(cost.netR.toFixed(6)),realized_r:Number(cost.netR.toFixed(6)),
            simulated_pnl_usd:Number(cost.netPnlUsd.toFixed(6)),net_simulated_pnl_usd:Number(cost.netPnlUsd.toFixed(6))};
        }
      }
      const {error:updateError}=await supabase.from("paper_trades").update(patch).eq("id",trade.id).eq("status","OPEN");
      if(updateError){updateFailed++;console.warn("Paper-trade update deferred",trade.id,updateError.message);continue;}
      checked++;if(outcome)completed++;
    }
  }
  return {checked,completed,update_failed:updateFailed};
}

async function updateOpenWatchSignals(supabase: any) {
  const now=Date.now(),nowIso=new Date(now).toISOString();
  const {data:signals,error}=await supabase.from("watch_signal_outcomes")
    .select("id,symbol,side,entry_price,stop_loss,take_profit,risk_reward,signal_created_at,last_checked_at,simulated_risk_usd,simulated_position_usd,entry_spread_bps,fee_rate_per_side,expires_at")
    .eq("status","OPEN").order("last_checked_at",{ascending:true}).limit(300);
  if(error)throw error;
  if(!signals?.length)return {checked:0,completed:0,expired:0};
  const groups=new Map<string,any[]>();
  for(const x of signals){const a=groups.get(x.symbol)??[];a.push(x);groups.set(x.symbol,a);}
  let checked=0,completed=0,expired=0;
  for(const [symbol,group] of groups){
    // Keep the complete funding window from each signal's creation.
    const earliest=Math.min(...group.map((x:any)=>new Date(x.signal_created_at).getTime()));
    const candleStart=Math.floor(Math.min(...group.map((x:any)=>new Date(x.last_checked_at).getTime()))/60000)*60000+60000;
    const [candles,funding]=await Promise.all([
      fetchMinuteCandles(symbol,candleStart,now),
      fetchFundingEvents(symbol,earliest,now)
    ]);
    if(!Array.isArray(candles)||!candles.length){
      // A WATCH must still expire at its deadline even if price history has a
      // gap. Record an explicitly unverified expiry; never fabricate a win,
      // loss, zero funding, or net P&L from missing candles.
      for(const signal of group){
        const expiryMs=new Date(signal.expires_at).getTime();
        if(Number.isFinite(expiryMs)&&now>=expiryMs){
          const {error:updateError}=await supabase.from("watch_signal_outcomes").update({
            status:"EXPIRED",exit_reason:"MAX_HOLD_24H_DATA_GAP",last_checked_at:new Date(expiryMs).toISOString(),
            funding_status:"UNAVAILABLE",funding_paid_usd:null,net_realized_r:null,net_simulated_pnl_usd:null,
            updated_at:new Date().toISOString()
          }).eq("id",signal.id).eq("status","OPEN");
          if(updateError)throw updateError;
          expired++;
        }
      }
      continue;
    }
    const closed=candles.filter((k:any[])=>Number(k[6])<now);
    for(const signal of group){
      const from=Math.floor(new Date(signal.last_checked_at).getTime()/60000)*60000+60000;
      const relevant=closed.filter((k:any[])=>Number(k[0])>=from&&Number(k[6])<=Math.min(now,new Date(signal.expires_at).getTime()));
      let outcome:any=null;
      for(const k of relevant){
        const result=evaluatePath({side:signal.side,high:Number(k[2]),low:Number(k[3]),stop:Number(signal.stop_loss),target:Number(signal.take_profit)});
        if(result){const win=result==="WIN",closeTime=Number(k[6]);
          const both=(signal.side==="LONG"?Number(k[2])>=Number(signal.take_profit):Number(k[3])<=Number(signal.take_profit))&&
            (signal.side==="LONG"?Number(k[3])<=Number(signal.stop_loss):Number(k[2])>=Number(signal.stop_loss));
          outcome={status:result,exit_price:win?signal.take_profit:signal.stop_loss,exit_at:new Date(closeTime).toISOString(),
            exit_reason:both?"BOTH_HIT_SAME_CANDLE":win?"TAKE_PROFIT":"STOP_LOSS",gross_realized_r:win?2:-1};break;
        }
      }
      const last=relevant[relevant.length-1];
      const expiryMs=new Date(signal.expires_at).getTime();
      const expiredNow=watchExpiry(new Date(signal.signal_created_at).getTime(),now);
      // The candle that proves coverage of the deadline may close after the
      // exact expiry timestamp. Do not evaluate that post-expiry candle for TP/SL,
      // but do use its close-time coverage to finalize the WATCH as EXPIRED.
      const expiryCovered=expiredNow&&closed.some((k:any[])=>Number(k[6])>=expiryMs);
      let patch:any=outcome??(expiryCovered?{status:"EXPIRED",exit_reason:"MAX_HOLD_24H",last_checked_at:new Date(expiryMs).toISOString(),updated_at:new Date().toISOString()}:last?{last_checked_at:new Date(Number(last[6])).toISOString(),updated_at:new Date().toISOString()}:null);
      if(outcome){
        const f=resolveFunding(funding,new Date(signal.signal_created_at).getTime(),new Date(outcome.exit_at).getTime());
        const notional=Number(signal.simulated_position_usd??0),feeRate=Number(signal.fee_rate_per_side??0.0005),slippageBps=Math.max(1,Number(signal.entry_spread_bps??2)/2);
        if(!f.available){
          patch={...outcome,last_checked_at:outcome.exit_at,funding_status:"UNAVAILABLE",
            fees_paid_usd:Number((notional*feeRate*2).toFixed(6)),slippage_cost_usd:Number((notional*slippageBps/10000*2).toFixed(6)),
            funding_paid_usd:null,net_realized_r:null,net_simulated_pnl_usd:null,updated_at:new Date().toISOString()};
        }else{
          const cost=calculateNetResult({grossR:Number(outcome.gross_realized_r),riskUsd:Number(signal.simulated_risk_usd??2),
            positionNotionalUsd:notional,feeRatePerSide:feeRate,slippageBpsPerSide:slippageBps,fundingRates:f.rates,side:signal.side});
          patch={...outcome,last_checked_at:outcome.exit_at,funding_status:"AVAILABLE",net_realized_r:Number(cost.netR.toFixed(6)),
            fees_paid_usd:Number(cost.feesUsd.toFixed(6)),slippage_cost_usd:Number(cost.slippageUsd.toFixed(6)),
            funding_paid_usd:Number(cost.fundingUsd.toFixed(6)),net_simulated_pnl_usd:Number(cost.netPnlUsd.toFixed(6)),updated_at:new Date().toISOString()};
        }
      }
      if(patch){const {error:updateError}=await supabase.from("watch_signal_outcomes").update(patch).eq("id",signal.id).eq("status","OPEN");if(updateError)throw updateError;checked++;if(outcome)completed++;if(patch.status==="EXPIRED")expired++;}
    }
  }
  return {checked,completed,expired};
}

Deno.serve(async(req)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  if(req.method!=="POST")return json({error:"POST required"},405);
  const url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if(!url||!key)return json({error:"Server configuration missing"},500);
  const supabase=createClient(url,key,{auth:{persistSession:false}});
  const cutoff=new Date(Date.now()-120000).toISOString();
  const { error: staleRunError } = await supabase.from("scan_runs")
    .update({ status: "failed", completed_at: new Date().toISOString(), error_message: "Scanner run exceeded the 2-minute lease and was marked stale." })
    .eq("status", "running").lt("started_at", cutoff);
  if (staleRunError) return json({ error: "Could not recover stale scanner runs", detail: staleRunError.message }, 500);
  const {data:activeRun}=await supabase.from("scan_runs").select("id").eq("status","running").gte("started_at",cutoff).limit(1).maybeSingle();
  if(activeRun)return json({ok:true,skipped:true,reason:"Previous V1 scan is still running",active_scan_id:activeRun.id},202);
  const {data:run,error:runErr}=await supabase.from("scan_runs").insert({status:"running"}).select("id").single();
  if(runErr||!run)return json({error:"Could not start scan",detail:runErr?.message},500);
  try {
    // Check exits before the slower market-wide scan so paper trades are updated first.
    const paperTradeUpdates = await updateOpenPaperTrades(supabase);
    const watchUpdates = await updateOpenWatchSignals(supabase);
    const [exchangeInfo,tickers,premiums]=await Promise.all([
      get("/fapi/v1/exchangeInfo"),get("/fapi/v1/ticker/24hr"),get("/fapi/v1/premiumIndex")
    ]);
    const active=new Set(exchangeInfo.symbols.filter((s:any)=>s.status==="TRADING"&&s.contractType==="PERPETUAL"&&s.quoteAsset==="USDT").map((s:any)=>s.symbol));
    const premiumMap=new Map(premiums.map((p:any)=>[p.symbol,p]));
    const selected=tickers.filter((t:any)=>active.has(t.symbol)&&Number(t.quoteVolume)>1_000_000).sort((a:any,b:any)=>Number(b.quoteVolume)-Number(a.quoteVolume)).slice(0,80);
    const rows:any[]=[],candidates:any[]=[],analyses:any[]=[];
    // Base market coverage for all 80 symbols; detailed technical and depth analysis for the 20 most liquid.
    for(let i=0;i<selected.length;i+=16){
      const batch=selected.slice(i,i+16);
      const enriched=await Promise.all(batch.map(async(t:any)=>{
        const p:any=premiumMap.get(t.symbol);
        const oiNow=selected.indexOf(t)<20 ? await optional("/fapi/v1/openInterest?symbol="+t.symbol) : null;
        const oi=oiNow?Number(oiNow.openInterest):null;
        return {t,p,oi,ratio:null};
      }));
      for(const x of enriched){
        const t=x.t,price=Number(t.lastPrice),change=Number(t.priceChangePercent),volume=Number(t.quoteVolume);
        rows.push({scan_id:run.id,symbol:t.symbol,last_price:price,price_change_pct:change,quote_volume:volume,funding_rate:x.p?Number(x.p.lastFundingRate):null,open_interest:x.oi,long_short_ratio:x.ratio});
      }
    }
    // Detailed requests are intentionally limited to the 40 highest-volume contracts with bounded concurrency.
    const detailed=selected.slice(0,20);
    for(let i=0;i<detailed.length;i+=10){
      const batch=detailed.slice(i,i+10);
      const result=await Promise.all(batch.map(async(t:any)=>{
        const symbol=t.symbol;
        const paths=[
          "/fapi/v1/klines?symbol="+symbol+"&interval=5m&limit=100",
          "/fapi/v1/klines?symbol="+symbol+"&interval=15m&limit=100",
          "/fapi/v1/klines?symbol="+symbol+"&interval=1h&limit=100",
          "/fapi/v1/klines?symbol="+symbol+"&interval=4h&limit=100",
          "/fapi/v1/depth?symbol="+symbol+"&limit=20",
          "/futures/data/openInterestHist?symbol="+symbol+"&period=5m&limit=2",
          "/futures/data/takerlongshortRatio?symbol="+symbol+"&period=5m&limit=1"
        ];
        const [k5,k15,k1h,k4h,depth,oiHist,taker]=await Promise.all(paths.map(optional));
        const tf:any={};
        if(k5)tf["5m"]=indicators(k5);
        if(k15)tf["15m"]=indicators(k15);
        if(k1h)tf["1h"]=indicators(k1h);
        if(k4h)tf["4h"]=indicators(k4h);
        const book=orderbook(depth);
        const oiOld=oiHist?.length>1?Number(oiHist[0].sumOpenInterestValue):null;
        const oiNew=oiHist?.length?Number(oiHist[oiHist.length-1].sumOpenInterestValue):null;
        const oiChange=oiOld&&oiNew!==null?(oiNew-oiOld)/oiOld*100:null;
        const takerRatio=taker?.[0]?Number(taker[0].buySellRatio):null;
        const longTrend=tf["4h"]?.trend,midTrend=tf["1h"]?.trend,shortTrend=tf["15m"]?.trend;
        const alignment=longTrend===midTrend&&midTrend===shortTrend&&longTrend!=="NEUTRAL"&&longTrend!=="UNAVAILABLE"?longTrend:"MIXED";
        const m5=tf["5m"],m15=tf["15m"];
        const momentumLong=!!m5&&m5.macd_histogram!==null&&m5.macd_histogram>0&&m5.rsi14>=50&&m5.rsi14<=75;
        const momentumShort=!!m5&&m5.macd_histogram!==null&&m5.macd_histogram<0&&m5.rsi14<=50&&m5.rsi14>=25;
        const longBook=!!book&&book.imbalance>=0.08,shortBook=!!book&&book.imbalance<=-0.08;
        const longTaker=takerRatio!==null&&takerRatio>=1.03,shortTaker=takerRatio!==null&&takerRatio<=0.97;
        const oiConfirmed=oiChange!==null&&oiChange>=0.15;
        // Indicator JSON has no priceChangePct field. Derive it from the last
        // fully closed 5m candle and its predecessor, never from the live candle.
        const closed5mPriceChangePct=Array.isArray(k5)&&k5.length>=3
          ? ((Number(k5[k5.length-2][4])-Number(k5[k5.length-3][4]))/Number(k5[k5.length-3][4]))*100
          : null;
        const directionCheckLong=confirmDirection({side:"LONG",oiChangePct:oiChange,takerBuySellRatio:takerRatio,priceChangePct:closed5mPriceChangePct,momentumConfirmed:momentumLong});
        const directionCheckShort=confirmDirection({side:"SHORT",oiChangePct:oiChange,takerBuySellRatio:takerRatio,priceChangePct:closed5mPriceChangePct,momentumConfirmed:momentumShort});
        const oiShortConfirmed=oiChange!==null&&oiChange>=0.15;
        const spreadConfirmed=!!book&&book.spreadBps!==null&&book.spreadBps<=5;
        const dataComplete=!!m5&&!!m15&&!!tf["1h"]&&!!tf["4h"]&&!!book&&!!oiHist?.length&&!!taker?.length;
        const pullbackLong=!!m15&&m15.close!==null&&m15.ema20!==null&&m15.atr14!==null&&m15.close>=m15.ema20&&Math.abs(m15.close-m15.ema20)<=m15.atr14*1.25;
        const pullbackShort=!!m15&&m15.close!==null&&m15.ema20!==null&&m15.atr14!==null&&m15.close<=m15.ema20&&Math.abs(m15.close-m15.ema20)<=m15.atr14*1.25;
        const price=Number(t.lastPrice),atr15=m15?.atr14??null;
        let side="WATCH",reasons:string[]=[],score=0,setup:any=null;
        if(alignment==="BULLISH"){score+=35;reasons.push("4h/1h/15m bullish alignment");}
        if(alignment==="BEARISH"){score+=35;reasons.push("4h/1h/15m bearish alignment");}
        if((alignment==="BULLISH"&&momentumLong)||(alignment==="BEARISH"&&momentumShort)){score+=15;reasons.push("5m momentum confirmation");}
        if((alignment==="BULLISH"&&longBook)||(alignment==="BEARISH"&&shortBook)){score+=15;reasons.push("Order-book imbalance confirms direction");}
        if((alignment==="BULLISH"&&longTaker)||(alignment==="BEARISH"&&shortTaker)){score+=10;reasons.push("Taker flow confirms direction");}
        if(oiConfirmed){score+=10;reasons.push("Open interest increasing");}
        if(Number(t.quoteVolume)>=10_000_000){score+=5;reasons.push("High liquidity");}
        if (alignment==="BULLISH" && directionCheckLong.confirmed && pullbackLong && longBook && spreadConfirmed && dataComplete) {
          setup = riskSetup("LONG", price, atr15);
          if (setup) { side="LONG"; score+=10; reasons.push("15m pullback, liquidity and baseline 1:2 risk model validated"); }
        }
        if (alignment==="BEARISH" && directionCheckShort.confirmed && pullbackShort && shortBook && spreadConfirmed && dataComplete) {
          setup = riskSetup("SHORT", price, atr15);
          if (setup) { side="SHORT"; score+=10; reasons.push("15m pullback, liquidity and baseline 1:2 risk model validated"); }
        }
        if (!dataComplete) reasons.push("Required market data incomplete");
        if (!spreadConfirmed) reasons.push("Spread filter failed or unavailable");
        const quality=dataComplete?"complete":"partial";
        const watchSide = alignment==="BULLISH" ? "LONG" : alignment==="BEARISH" ? "SHORT" : null;
        const watchSetup = side==="WATCH" && score>=70 && watchSide ? riskSetup(watchSide,price,atr15) : null;
        const identitySide = side==="WATCH" ? (watchSetup ? watchSide : null) : side;
        const setupIdentityKey = identitySide && Array.isArray(k5) && k5.length >= 2
          ? makeSetupKey({symbol,side:identitySide as "LONG"|"SHORT",closed5mOpenTime:Number(k5[k5.length-2][0]),trendAlignment:alignment,entry:side==="WATCH"?watchSetup!.entry:setup!.entry,stop:side==="WATCH"?watchSetup!.stop:setup!.stop,target:side==="WATCH"?watchSetup!.target:setup!.target,tickSize:Number((exchangeInfo.symbols.find((z:any)=>z.symbol===symbol)?.filters??[]).find((f:any)=>f.filterType==="PRICE_FILTER")?.tickSize??0)})
          : null;
        const analysis={scan_id:run.id,symbol, timeframe_data:tf,orderbook_imbalance:book?.imbalance??null,orderbook_bid_usd:book?.bidUsd??null,orderbook_ask_usd:book?.askUsd??null,spread_bps:book?.spreadBps??null,open_interest_usd:oiNew,open_interest_change_pct:oiChange,taker_buy_sell_ratio:takerRatio,liquidation_buy_usd:null,liquidation_sell_usd:null,liquidation_source:"live_public_websocket_in_dashboard_only",data_quality:quality,trend_alignment:alignment,signal_side:side,signal_score:score,risk_reward:setup?.rr??null,entry_price:setup?.entry??null,stop_loss:setup?.stop??null,take_profit:setup?.target??null,reasons};
        return {analysis,candidate:{scan_id:run.id,symbol,side,score,entry_price:setup?.entry??watchSetup?.entry??price,take_profit:setup?.target??watchSetup?.target??null,stop_loss:setup?.stop??watchSetup?.stop??null,reasons,risk_reward:setup?.rr??watchSetup?.rr??null,confidence_label:score>=85?"HIGH":score>=70?"MEDIUM":"LOW",validation_status:side==="WATCH"?"WATCH_ONLY":"RISK_CHECKED_NOT_EXECUTED",setup_identity_key:setupIdentityKey,entry_spread_bps:book?.spreadBps??null,watch_side:side==="WATCH"?watchSide:null}};
      }));
      for(const x of result){analyses.push(x.analysis);candidates.push(x.candidate);}
    }
    // Keep the watchlist complete: all 80 markets get a WATCH row; replace the top 20 with their validated results.
    const bySymbol=new Map(candidates.map(x=>[x.symbol,x]));
    for(const row of rows){if(!bySymbol.has(row.symbol))candidates.push({scan_id:run.id,symbol:row.symbol,side:"WATCH",score:0,entry_price:Number(row.last_price),take_profit:null,stop_loss:null,reasons:["Detailed analysis not run: outside top 20 by quote volume"],risk_reward:null,confidence_label:"LOW",validation_status:"WATCH_ONLY"});}
    const [snapRes,candRes,analysisRes]=await Promise.all([
      supabase.from("market_snapshots").insert(rows),
      supabase.from("trade_candidates").insert(candidates),
      supabase.from("market_analysis").insert(analyses)
    ]);
    if(snapRes.error)throw snapRes.error;if(candRes.error)throw candRes.error;if(analysisRes.error)throw analysisRes.error;
    const paperTradesCreated = await createPaperTrades(supabase, run.id);
    const watchRecords = candidates.filter((c:any)=>c.side==="WATCH"&&c.score>=70&&c.setup_identity_key&&c.watch_side&&c.stop_loss!==null&&c.take_profit!==null).map((c:any)=>({
      scan_id:c.scan_id,symbol:c.symbol,side:c.watch_side,setup_identity_key:c.setup_identity_key,
      entry_price:c.entry_price,stop_loss:c.stop_loss,take_profit:c.take_profit,risk_reward:2,
      signal_created_at:new Date().toISOString(),last_checked_at:new Date().toISOString(),expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),
      simulated_risk_usd:2,simulated_position_usd:Number((2*Number(c.entry_price)/Math.abs(Number(c.entry_price)-Number(c.stop_loss))).toFixed(2)),
      entry_spread_bps:c.entry_spread_bps,fee_rate_per_side:Number(Deno.env.get("SCANNER_TAKER_FEE_RATE")??"0.0005")
    }));
    let watchTracked = 0;
    if(watchRecords.length){
      const {data:watchInserted,error:watchError}=await supabase.from("watch_signal_outcomes").upsert(watchRecords,{onConflict:"setup_identity_key",ignoreDuplicates:true}).select("id");
      if(watchError)throw watchError;
      watchTracked=watchInserted?.length??0;
    }
    await supabase.from("scan_runs").update({status:"completed",completed_at:new Date().toISOString(),symbols_scanned:rows.length}).eq("id",run.id);
    return json({ok:true,scan_id:run.id,symbols_scanned:rows.length,detailed_analyses:analyses.length,validated_setups:candidates.filter(x=>x.side!=="WATCH").length,paper_trades_created:paperTradesCreated,watch_setups_tracked:watchTracked,watch_signals_checked:watchUpdates.checked,watch_signals_completed:watchUpdates.completed,watch_signals_expired:watchUpdates.expired,paper_trades_checked:paperTradeUpdates.checked,paper_trades_completed:paperTradeUpdates.completed,paper_trade_updates_deferred:paperTradeUpdates.update_failed,liquidations:"Not stored by the scanner; public all-market WebSocket is shown live in dashboard while open.",note:"Paper trades are tracked from generated LONG/SHORT signals only. WATCH rows are excluded. A 1m candle touching both TP and SL is conservatively counted as a LOSS. No real orders are placed."});
  }catch(error){
    const message=error instanceof Error?error.message:JSON.stringify(error);
    await supabase.from("scan_runs").update({status:"failed",completed_at:new Date().toISOString(),error_message:message}).eq("id",run.id);
    return json({error:"Scan failed",detail:message,scan_id:run.id},502);
  }
});