import { config } from "../config.js";
import { DEFAULT_MODEL, type FeeKind } from "./model.js";
import { DEFAULT_STRATEGY, type StrategyConfig } from "./strategy.js";
import { OBI_METRICS } from "@updown/protocol";
import type { ObiScoreConfig } from "../analysis/obi.js";

/**
 * Mercado de prediccion al que se aplican los motores. Mismas reglas y umbrales; cambian como se resuelve y la comision:
 * polymarket = TWAP de 60 s de Chainlink, comision feeRate·p·(1-p) · predict = precio puntual de Chainlink (sin TWAP; el basis
 * se mide contra una media corta de Binance), comision feeRate·min(p, 1-p). Ver docs/features/predict-markets.md.
 */
export type Venue = "polymarket" | "predict";

/** Lo que cambia por mercado: ventana TWAP, ventana del basis y comision */
function venueModel(venue: Venue): { twapSeconds: number; basisSeconds: number; feeRate: number; feeKind: FeeKind } {
  return venue === "predict"
    ? { twapSeconds: 0, basisSeconds: config.predict.basisSeconds, feeRate: config.predict.feeRate, feeKind: "min" }
    : { twapSeconds: config.pmTwapSeconds, basisSeconds: config.pmTwapSeconds, feeRate: config.pmFeeRate, feeKind: "pq" };
}

/** Configuracion efectiva del motor de senales segun las variables PM_* (la que usan el servidor y los replays). */
export function serverStrategy(venue: Venue = "polymarket"): StrategyConfig {
  const v = venueModel(venue);
  return {
    ...DEFAULT_STRATEGY,
    model: { ...DEFAULT_MODEL, modelWeight: config.pmModelWeight, flowGain: config.pmFlowGain, twapSeconds: v.twapSeconds, basisSeconds: v.basisSeconds },
    feeRate: v.feeRate,
    feeKind: v.feeKind,
    slippage: config.pmSlippage,
    minEdge: config.pmMinEdge,
    exitMargin: config.pmExitMargin,
    bankroll: config.pmBankroll,
    kellyFraction: config.pmKellyFraction,
    maxStakePct: config.pmMaxStakePct,
    maxMarketPct: config.pmMaxMarketPct,
    warmupS: config.pmWarmupS,
    noEntryS: config.pmNoEntryS,
  };
}

/** Como el motor O convierte el OBI en "flujo" (variables PM_O_*): metrica, ventana y OBI con el que el flujo vale 1. */
export function serverObi(): ObiScoreConfig {
  const o = config.pmObi;
  const metric = (OBI_METRICS as readonly string[]).indexOf(o.metric);
  return { metric: metric >= 0 ? metric : OBI_METRICS.indexOf("top5"), windowS: o.windowS, full: o.full };
}
