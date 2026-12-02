import test from "node:test";
import assert from "node:assert/strict";
import { confirmDirection, makeSetupKey, calculateNetResult } from "./repair-model.ts";

test("LONG requires expanding OI, buyer flow, rising price and momentum", () => {
  assert.equal(confirmDirection({side:"LONG",oiChangePct:0.3,takerBuySellRatio:1.1,priceChangePct:0.2,momentumConfirmed:true}).confirmed, true);
  assert.equal(confirmDirection({side:"LONG",oiChangePct:0.3,takerBuySellRatio:0.9,priceChangePct:0.2,momentumConfirmed:true}).confirmed, false);
});

test("SHORT requires expanding OI, seller flow, falling price and momentum", () => {
  assert.equal(confirmDirection({side:"SHORT",oiChangePct:0.3,takerBuySellRatio:0.9,priceChangePct:-0.2,momentumConfirmed:true}).confirmed, true);
  assert.equal(confirmDirection({side:"SHORT",oiChangePct:0.3,takerBuySellRatio:1.1,priceChangePct:-0.2,momentumConfirmed:true}).confirmed, false);
});

test("missing data fails closed", () => {
  assert.equal(confirmDirection({side:"SHORT",oiChangePct:null,takerBuySellRatio:0.9,priceChangePct:-0.2,momentumConfirmed:true}).confirmed, false);
});

test("same unchanged 5m setup has stable identity; next candle differs", () => {
  const a = makeSetupKey({symbol:"BTCUSDT",side:"LONG",closed5mOpenTime:1800000000000,trendAlignment:"BULLISH"});
  const b = makeSetupKey({symbol:"btcusdt",side:"LONG",closed5mOpenTime:1800000000000,trendAlignment:"BULLISH"});
  const c = makeSetupKey({symbol:"BTCUSDT",side:"LONG",closed5mOpenTime:1800000300000,trendAlignment:"BULLISH"});
  assert.equal(a,b);
  assert.notEqual(a,c);
});

test("cost accounting deducts two-sided fees and slippage and applies funding direction", () => {
  const r = calculateNetResult({grossR:2,riskUsd:2,positionNotionalUsd:400,feeRatePerSide:0.0004,slippageBpsPerSide:2,fundingRates:[0.0001,0.0001],side:"LONG"});
  assert.equal(r.feesUsd,0.32);
  assert.equal(r.slippageUsd,0.16);
  assert.equal(r.fundingUsd,0.08);
  assert.equal(r.netPnlUsd,3.44);
  const short = calculateNetResult({grossR:2,riskUsd:2,positionNotionalUsd:400,feeRatePerSide:0.0004,slippageBpsPerSide:2,fundingRates:[0.0001],side:"SHORT"});
  assert.equal(short.fundingUsd,-0.04);
});

test("invalid cost inputs are rejected", () => {
  assert.throws(() => calculateNetResult({grossR:2,riskUsd:0,positionNotionalUsd:400,feeRatePerSide:0.0004,slippageBpsPerSide:2,fundingRates:[],side:"LONG"}));
});
