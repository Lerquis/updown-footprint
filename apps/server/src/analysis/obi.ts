import { OBI_METRICS, type ObiSample } from "@updown/protocol";

/**
 * Order book imbalance (OBI): `(bid − ask) / (bid + ask)` de la liquidez en reposo, en [−1, +1].
 * Funciones puras (prueba en `obi.test.ts`). Solo para ver y estudiar: ningún motor lo usa (docs/features/obi.md).
 */

/** Anchos de banda alrededor del mid, en fracción del precio (1 bps = 0,01 %) */
export const OBI_BAND_NEAR = 0.0002; // 2 bps
export const OBI_BAND_FAR = 0.001; // 10 bps
export const OBI_TOP_LEVELS = 5;

export interface ObiReading {
  mid: number;
  /** un valor por métrica, en el orden de `OBI_METRICS` */
  values: number[];
}

const imbalance = (bid: number, ask: number): number => (bid + ask > 0 ? (bid - ask) / (bid + ask) : 0);

interface SideScan {
  /** cantidad del mejor nivel */
  best: number;
  /** cantidad de los 5 mejores niveles */
  top: number;
  near: number;
  far: number;
  /** cantidad dentro de la banda lejana ponderada por cercanía (1 en el mid → 0 en el borde) */
  weighted: number;
}

/** Un solo recorrido del lado (sin ordenar ni reservar memoria por nivel): se llama ~10 veces por segundo. */
function scanSide(side: Map<number, number>, mid: number, bids: boolean): SideScan {
  const near = mid * OBI_BAND_NEAR;
  const far = mid * OBI_BAND_FAR;
  // los 5 mejores niveles (precio y cantidad), el mejor primero
  const tp: number[] = [];
  const tq: number[] = [];
  const out: SideScan = { best: 0, top: 0, near: 0, far: 0, weighted: 0 };
  for (const [p, q] of side) {
    const d = bids ? mid - p : p - mid;
    if (tp.length < OBI_TOP_LEVELS || (bids ? p > tp[tp.length - 1]! : p < tp[tp.length - 1]!)) {
      let i = tp.length < OBI_TOP_LEVELS ? tp.length : OBI_TOP_LEVELS - 1;
      while (i > 0 && (bids ? p > tp[i - 1]! : p < tp[i - 1]!)) {
        tp[i] = tp[i - 1]!;
        tq[i] = tq[i - 1]!;
        i--;
      }
      tp[i] = p;
      tq[i] = q;
    }
    if (d <= far) {
      out.far += q;
      out.weighted += q * (1 - d / far);
      if (d <= near) out.near += q;
    }
  }
  out.best = tq[0] ?? 0;
  for (const q of tq) out.top += q;
  return out;
}

/** Lectura del libro (precio → cantidad por lado). null si falta un lado. */
export function computeObi(bids: Map<number, number>, asks: Map<number, number>): ObiReading | null {
  if (!bids.size || !asks.size) return null;
  let bestBid = 0;
  for (const p of bids.keys()) if (p > bestBid) bestBid = p;
  let bestAsk = Infinity;
  for (const p of asks.keys()) if (p < bestAsk) bestAsk = p;
  if (!(bestBid > 0) || !Number.isFinite(bestAsk) || bestAsk < bestBid) return null;
  const mid = (bestBid + bestAsk) / 2;
  const b = scanSide(bids, mid, true);
  const a = scanSide(asks, mid, false);
  // mismo orden que OBI_METRICS: l1, top5, b2, b10, w
  return { mid, values: [imbalance(b.best, a.best), imbalance(b.top, a.top), imbalance(b.near, a.near), imbalance(b.far, a.far), imbalance(b.weighted, a.weighted)] };
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * Junta las lecturas (una por actualización del libro, ~cada 100 ms) en una muestra por segundo del reloj de Binance.
 * La muestra de un segundo se entrega al llegar la primera lectura del siguiente. Lecturas de segundos anteriores al actual se ignoran.
 */
export class ObiAggregator {
  private bucket = -1;
  private n = 0;
  private mid = 0;
  private last: number[] = [];
  private sum: number[] = [];
  private min: number[] = [];
  private max: number[] = [];

  constructor(private readonly onSample: (s: ObiSample) => void) {}

  push(time: number, reading: ObiReading): void {
    const b = Math.floor(time / 1000) * 1000;
    if (b < this.bucket) return;
    if (b !== this.bucket) {
      this.flush();
      this.bucket = b;
      this.n = 0;
      this.sum = OBI_METRICS.map(() => 0);
      this.min = OBI_METRICS.map(() => Infinity);
      this.max = OBI_METRICS.map(() => -Infinity);
    }
    this.n++;
    this.mid = reading.mid;
    this.last = reading.values;
    reading.values.forEach((v, i) => {
      this.sum[i]! += v;
      if (v < this.min[i]!) this.min[i] = v;
      if (v > this.max[i]!) this.max[i] = v;
    });
  }

  private flush(): void {
    if (this.n === 0) return;
    this.onSample({
      time: this.bucket,
      mid: this.mid,
      last: this.last.map(r4),
      mean: this.sum.map((s) => r4(s / this.n)),
      min: this.min.map(r4),
      max: this.max.map(r4),
    });
  }
}

/** Como el motor O convierte el OBI en "flujo" (docs/features/obi-engine.md) */
export interface ObiScoreConfig {
  /** posicion de la metrica en `OBI_METRICS` */
  metric: number;
  /** segundos que se promedian (los ultimos antes de T) */
  windowS: number;
  /** OBI con el que el flujo vale 1 (con la mitad vale 0,5; se corta en +-1) */
  full: number;
}

/**
 * Flujo (-1..1) que el motor O le da al modelo en el segundo `T`: media de `mean[metric]` de las muestras de los `windowS` segundos
 * COMPLETOS anteriores a T (muestra de [t, t+1 s) con t + 1 s <= T), dividida entre `full`. Sin muestras = 0 (el modelo queda como el
 * de control). `samples` va de antiguo a reciente. Puro, y sale solo de lo que se guarda (`obi_samples`): se puede reproducir.
 */
export function obiScore(samples: readonly ObiSample[], T: number, cfg: ObiScoreConfig): number {
  let sum = 0;
  let n = 0;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (s.time + 1000 > T) continue;
    if (s.time < T - cfg.windowS * 1000) break;
    sum += s.mean[cfg.metric] ?? 0;
    n++;
  }
  if (!n) return 0;
  return Math.max(-1, Math.min(1, sum / n / cfg.full));
}
