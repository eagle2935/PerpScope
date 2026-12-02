import test from "node:test";
import assert from "node:assert/strict";
import {confirmDirection,makeSetupKey,calculateNetResult,resolveFunding,evaluatePath,watchExpiry} from "./repair-model.ts";
test("LONG and SHORT confirmation are symmetric and fail closed",()=>{
 assert.equal(confirmDirection({side:"LONG",oiChangePct:.3,takerBuySellRatio:1.1,priceChangePct:.2,momentumConfirmed:true}).confirmed,true);
 assert.equal(confirmDirection({side:"SHORT",oiChangePct:.3,takerBuySellRatio:.9,priceChangePct:-.2,momentumConfirmed:true}).confirmed,true);
 assert.equal(confirmDirection({side:"SHORT",oiChangePct:.3,takerBuySellRatio:1.1,priceChangePct:-.2,momentumConfirmed:true}).confirmed,false);
 assert.equal(confirmDirection({side:"LONG",oiChangePct:null,takerBuySellRatio:1.1,priceChangePct:.2,momentumConfirmed:true}).confirmed,false);
});
test("setup identity includes closed candle and normalized entry, stop and target",()=>{
 const base={symbol:"BTCUSDT",side:"LONG" as const,closed5mOpenTime:1800000000000,trendAlignment:"BULLISH",entry:100,stop:98,target:104,tickSize:.1};
 assert.equal(makeSetupKey(base),makeSetupKey({...base,symbol:"btcusdt",entry:100.01}));
 assert.notEqual(makeSetupKey(base),makeSetupKey({...base,closed5mOpenTime:1800000300000}));
 assert.equal(makeSetupKey(base),makeSetupKey({...base,target:104.2}));
});
test("fees, slippage and funding are deducted directionally",()=>{
 const r=calculateNetResult({grossR:2,riskUsd:2,positionNotionalUsd:400,feeRatePerSide:.0004,slippageBpsPerSide:2,fundingRates:[.0001,.0001],side:"LONG"});
 assert.equal(r.feesUsd,.32);assert.equal(r.slippageUsd,.16);assert.equal(r.fundingUsd,.08);assert.equal(r.netPnlUsd,3.44);
 assert.equal(calculateNetResult({grossR:2,riskUsd:2,positionNotionalUsd:400,feeRatePerSide:.0004,slippageBpsPerSide:2,fundingRates:[.0001],side:"SHORT"}).fundingUsd,-.04);
});
test("funding fetch failure is unavailable, not a zero-cost observation",()=>{
 assert.deepEqual(resolveFunding(null,0,100),{available:false,rates:[]});
 assert.deepEqual(resolveFunding([{fundingTime:50,fundingRate:.0001}],0,100),{available:true,rates:[.0001]});
 assert.deepEqual(resolveFunding([{fundingTime:50,fundingRate:"bad"}],0,100),{available:false,rates:[]});
 assert.deepEqual(resolveFunding([{fundingTime:"bad",fundingRate:.0001}],0,100),{available:false,rates:[]});
 assert.deepEqual(resolveFunding([],0,100),{available:true,rates:[]});
});
test("same candle TP and SL resolves conservatively as loss",()=>{
 assert.equal(evaluatePath({side:"LONG",high:105,low:95,stop:98,target:104}),"LOSS");
 assert.equal(evaluatePath({side:"SHORT",high:105,low:95,stop:102,target:96}),"LOSS");
 assert.equal(evaluatePath({side:"LONG",high:103,low:99,stop:98,target:104}),null);
});
test("WATCH signal expires at max hold",()=>{
 assert.equal(watchExpiry(0,24*60*60*1000),true);assert.equal(watchExpiry(0,1000),false);
});

test("WATCH expiry coverage accepts the first fully closed candle after an off-minute deadline",()=>{
 const expiry=24*60*60*1000+37_000;
 const candlesBefore=[ [expiry-60_000,0,0,0,0,0,expiry-1] ];
 const candlesAfter=[ ...candlesBefore, [expiry+1,0,0,0,0,0,expiry+60_000] ];
 assert.equal(candlesBefore.some((k:number[])=>k[6]>=expiry),false);
 assert.equal(candlesAfter.some((k:number[])=>k[6]>=expiry),true);
});
