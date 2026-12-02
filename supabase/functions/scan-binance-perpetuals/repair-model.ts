export type Direction = "LONG" | "SHORT";

export type DirectionalInputs = {
  side: Direction;
  oiChangePct: number | null;
  takerBuySellRatio: number | null;
  priceChangePct: number | null;
  momentumConfirmed: boolean;
};

export function confirmDirection(x: DirectionalInputs): { confirmed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (x.oiChangePct === null || x.takerBuySellRatio === null || x.priceChangePct === null) {
    return { confirmed: false, reasons: ["Missing OI, taker-flow, or price-change data"] };
  }
  const oiExpanding = x.oiChangePct >= 0.15;
  const oiContracting = x.oiChangePct <= -0.15;
  const aligned = x.side === "LONG"
    ? oiExpanding && x.takerBuySellRatio >= 1.03 && x.priceChangePct > 0 && x.momentumConfirmed
    : oiExpanding && x.takerBuySellRatio <= 0.97 && x.priceChangePct < 0 && x.momentumConfirmed;
  if (!oiExpanding) reasons.push("Open interest is not expanding enough to confirm new positioning");
  if (x.side === "LONG" && x.takerBuySellRatio < 1.03) reasons.push("Taker flow is not buyer-dominant");
  if (x.side === "SHORT" && x.takerBuySellRatio > 0.97) reasons.push("Taker flow is not seller-dominant");
  if (x.side === "LONG" && x.priceChangePct <= 0) reasons.push("Price is not rising with expanding open interest");
  if (x.side === "SHORT" && x.priceChangePct >= 0) reasons.push("Price is not falling with expanding open interest");
  if (!x.momentumConfirmed) reasons.push("5m momentum does not confirm direction");
  if (oiContracting) reasons.push("Open interest is contracting; treat as position closing, not fresh directional participation");
  return { confirmed: aligned, reasons: aligned ? ["OI expansion, price movement, taker flow and 5m momentum align"] : reasons };
}

export function makeSetupKey(input: {
  symbol: string;
  side: Direction;
  closed5mOpenTime: number;
  trendAlignment: string;
  entryBucketPct?: number;
}): string {
  if (!input.symbol || !Number.isFinite(input.closed5mOpenTime) || input.closed5mOpenTime <= 0) {
    throw new Error("A symbol and valid closed 5m candle timestamp are required");
  }
  const bucket = Math.round((input.entryBucketPct ?? 0) * 100);
  return [input.symbol.toUpperCase(), input.side, input.closed5mOpenTime, input.trendAlignment, bucket].join(":");
}

export type CostInputs = {
  grossR: number;
  riskUsd: number;
  positionNotionalUsd: number;
  feeRatePerSide: number;
  slippageBpsPerSide: number;
  fundingRates: number[];
  side: Direction;
};

export function calculateNetResult(x: CostInputs) {
  const values = [x.grossR, x.riskUsd, x.positionNotionalUsd, x.feeRatePerSide, x.slippageBpsPerSide];
  if (!values.every(Number.isFinite) || x.riskUsd <= 0 || x.positionNotionalUsd <= 0 ||
      x.feeRatePerSide < 0 || x.slippageBpsPerSide < 0 || !x.fundingRates.every(Number.isFinite)) {
    throw new Error("Invalid paper-trade cost inputs");
  }
  const feesUsd = x.positionNotionalUsd * x.feeRatePerSide * 2;
  const slippageUsd = x.positionNotionalUsd * (x.slippageBpsPerSide / 10000) * 2;
  const fundingRateSum = x.fundingRates.reduce((a, b) => a + b, 0);
  const fundingUsd = x.positionNotionalUsd * fundingRateSum * (x.side === "LONG" ? 1 : -1);
  const totalCostsUsd = feesUsd + slippageUsd + fundingUsd;
  return {
    feesUsd,
    slippageUsd,
    fundingUsd,
    totalCostsUsd,
    grossPnlUsd: x.grossR * x.riskUsd,
    netPnlUsd: x.grossR * x.riskUsd - totalCostsUsd,
    netR: x.grossR - totalCostsUsd / x.riskUsd,
  };
}
