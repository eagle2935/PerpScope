export type Direction = "LONG" | "SHORT";
export type DirectionalInputs = { side: Direction; oiChangePct: number | null; takerBuySellRatio: number | null; priceChangePct: number | null; momentumConfirmed: boolean };
export function confirmDirection(x: DirectionalInputs): { confirmed: boolean; reasons: string[] } {
  if (![x.oiChangePct,x.takerBuySellRatio,x.priceChangePct].every(v=>v!==null&&Number.isFinite(v)))
    return {confirmed:false,reasons:["Missing or invalid OI, taker-flow, or price-change data"]};
  const oi=Number(x.oiChangePct), taker=Number(x.takerBuySellRatio), price=Number(x.priceChangePct);
  const aligned=oi>=0.15 && x.momentumConfirmed && (x.side==="LONG" ? taker>=1.03&&price>0 : taker<=0.97&&price<0);
  return {confirmed:aligned,reasons:aligned?["OI expansion, price movement, taker flow and 5m momentum align"]:["Directional participation is not fully aligned"]};
}
export function makeSetupKey(input:{symbol:string;side:Direction;closed5mOpenTime:number;trendAlignment:string;entry:number;stop:number;target:number;tickSize:number}):string {
  if(!input.symbol||![input.closed5mOpenTime,input.entry,input.stop,input.target,input.tickSize].every(Number.isFinite)||
    input.closed5mOpenTime<=0||input.tickSize<=0||input.entry<=0||input.stop<=0||input.target<=0)
    throw new Error("Valid symbol, closed candle, prices and tick size are required");
  // One identity per directional setup per fully closed 5m candle. Price jitter
  // within that candle must not mint another paper entry after a prior exit.
  return [input.symbol.toUpperCase(),input.side,input.closed5mOpenTime,input.trendAlignment].join(":");
}

export type CostInputs={grossR:number;riskUsd:number;positionNotionalUsd:number;feeRatePerSide:number;slippageBpsPerSide:number;fundingRates:number[];side:Direction};
export function calculateNetResult(x:CostInputs) {
  const values=[x.grossR,x.riskUsd,x.positionNotionalUsd,x.feeRatePerSide,x.slippageBpsPerSide];
  if(!values.every(Number.isFinite)||x.riskUsd<=0||x.positionNotionalUsd<=0||x.feeRatePerSide<0||x.slippageBpsPerSide<0||!Array.isArray(x.fundingRates)||!x.fundingRates.every(Number.isFinite)) throw new Error("Invalid paper-trade cost inputs");
  const feesUsd=x.positionNotionalUsd*x.feeRatePerSide*2, slippageUsd=x.positionNotionalUsd*x.slippageBpsPerSide/10000*2;
  const fundingUsd=x.positionNotionalUsd*x.fundingRates.reduce((a,b)=>a+b,0)*(x.side==="LONG"?1:-1);
  const totalCostsUsd=feesUsd+slippageUsd+fundingUsd;
  return {feesUsd,slippageUsd,fundingUsd,totalCostsUsd,grossPnlUsd:x.grossR*x.riskUsd,netPnlUsd:x.grossR*x.riskUsd-totalCostsUsd,netR:x.grossR-totalCostsUsd/x.riskUsd};
}
export function resolveFunding(events:unknown, startMs:number, endMs:number):{available:boolean;rates:number[]} {
  if(!Array.isArray(events)||!Number.isFinite(startMs)||!Number.isFinite(endMs)||endMs<startMs) return {available:false,rates:[]};
  // Reject malformed rows anywhere in the response. Silently dropping a bad
  // settlement can understate costs, so the entire sample becomes unavailable.
  if(events.some((e:any)=>!Number.isFinite(Number(e?.fundingTime))||!Number.isFinite(Number(e?.fundingRate))))
    return {available:false,rates:[]};
  const relevant=events.filter((e:any)=>Number(e.fundingTime)>=startMs&&Number(e.fundingTime)<=endMs);
  return {available:true,rates:relevant.map((e:any)=>Number(e.fundingRate))};
}
export function evaluatePath(input:{side:Direction;high:number;low:number;stop:number;target:number}):"WIN"|"LOSS"|null {
  const tp=input.side==="LONG"?input.high>=input.target:input.low<=input.target;
  const sl=input.side==="LONG"?input.low<=input.stop:input.high>=input.stop;
  if(!tp&&!sl)return null;
  return tp&&!sl?"WIN":"LOSS";
}
export function watchExpiry(signalTimeMs:number, nowMs:number, maxHoldMs=24*60*60*1000):boolean {
  return Number.isFinite(signalTimeMs)&&Number.isFinite(nowMs)&&nowMs-signalTimeMs>=maxHoldMs;
}
