import type { PressureSample } from "@updown/protocol";

/**
 * Presión de mercado (docs/features/pressure.md): tres lecturas por segundo del reloj de Binance, todas funciones puras
 * (prueba en `pressure.test.ts`). Solo para ver y estudiar: ningún motor las lee.
 *  1. OFI (order flow imbalance, Cont-Kukanov-Stoikov) del mejor nivel del libro: cuánto volumen se añade o se retira en el top of book
 *     entre dos actualizaciones consecutivas.
 *  2. Intensidad de la cinta: trades por segundo y volumen frente a su media móvil (z-score).
 *  3. Cascadas de liquidaciones (`@forceOrder`, solo futures): cluster de cierres forzados en la misma dirección.
 */

// ───────────────────────── OFI ─────────────────────────

/** Mejor bid y mejor ask con su cantidad */
export interface TopOfBook {
  bidP: number;
  bidQ: number;
  askP: number;
  askQ: number;
}

/** Top of book de un libro (precio → cantidad por lado), un solo recorrido por lado. null si falta un lado o está cruzado. */
export function topOfBook(bids: Map<number, number>, asks: Map<number, number>): TopOfBook | null {
  if (!bids.size || !asks.size) return null;
  let bidP = 0;
  let bidQ = 0;
  for (const [p, q] of bids)
    if (p > bidP) {
      bidP = p;
      bidQ = q;
    }
  let askP = Infinity;
  let askQ = 0;
  for (const [p, q] of asks)
    if (p < askP) {
      askP = p;
      askQ = q;
    }
  if (!(bidP > 0) || !Number.isFinite(askP) || askP < bidP) return null;
  return { bidP, bidQ, askP, askQ };
}

/**
 * OFI entre dos lecturas consecutivas del top of book (Cont, Kukanov y Stoikov, 2014):
 *   e = 1[bidP ≥ bidP'] · bidQ − 1[bidP ≤ bidP'] · bidQ' − 1[askP ≤ askP'] · askQ + 1[askP ≥ askP'] · askQ'
 * (' = lectura anterior). Positivo = presión compradora: entra volumen en el bid, sube el bid, o desaparece volumen del ask / sube el ask.
 * Se mide en activo base.
 */
export function ofiStep(prev: TopOfBook, cur: TopOfBook): number {
  return (
    (cur.bidP >= prev.bidP ? cur.bidQ : 0) -
    (cur.bidP <= prev.bidP ? prev.bidQ : 0) -
    (cur.askP <= prev.askP ? cur.askQ : 0) +
    (cur.askP >= prev.askP ? prev.askQ : 0)
  );
}

// ───────────────────────── Estadísticos móviles ─────────────────────────

/** Los últimos `capacity` valores, con media, desviación típica y RMS (recalculados exactos: son ≤ ~900 valores y se piden 1 vez por segundo) */
export class RollingStats {
  private readonly buf: number[] = [];
  constructor(private readonly capacity: number) {}

  push(x: number): void {
    this.buf.push(x);
    if (this.buf.length > this.capacity) this.buf.shift();
  }

  get count(): number {
    return this.buf.length;
  }

  mean(): number {
    return this.buf.length ? this.buf.reduce((a, b) => a + b, 0) / this.buf.length : 0;
  }

  std(): number {
    const n = this.buf.length;
    if (n < 2) return 0;
    const m = this.mean();
    return Math.sqrt(this.buf.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  }

  rms(): number {
    return this.buf.length ? Math.sqrt(this.buf.reduce((a, b) => a + b * b, 0) / this.buf.length) : 0;
  }

  /** z-score de `x` frente a la ventana (0 si hay menos de `minN` valores o la ventana es plana) */
  z(x: number, minN: number): number {
    if (this.buf.length < minN) return 0;
    const s = this.std();
    return s > 0 ? (x - this.mean()) / s : 0;
  }

  /** `x` entre el RMS de la ventana: escala una magnitud con signo sin restarle la media (0 si no hay historia suficiente) */
  scaled(x: number, minN: number): number {
    if (this.buf.length < minN) return 0;
    const r = this.rms();
    return r > 0 ? x / r : 0;
  }
}

// ───────────────────────── Liquidaciones ─────────────────────────

/** Liquidaciones de un tramo, por dirección. buy = compras forzadas (shorts liquidados) · sell = ventas forzadas (longs liquidados) */
export interface LiqWindow {
  buyN: number;
  buyUsd: number;
  sellN: number;
  sellUsd: number;
}

export interface CascadeConfig {
  /** eventos mínimos en la dirección */
  minEvents: number;
  /** USD mínimos liquidados en la dirección */
  minUsd: number;
  /** la dirección debe liquidar al menos `dominance` veces lo de la contraria */
  dominance: number;
}

/** +1 = cascada de compras forzadas (shorts), −1 = de ventas forzadas (longs), 0 = no hay cluster */
export function detectCascade(w: LiqWindow, cfg: CascadeConfig): -1 | 0 | 1 {
  if (w.buyN >= cfg.minEvents && w.buyUsd >= cfg.minUsd && w.buyUsd >= cfg.dominance * w.sellUsd) return 1;
  if (w.sellN >= cfg.minEvents && w.sellUsd >= cfg.minUsd && w.sellUsd >= cfg.dominance * w.buyUsd) return -1;
  return 0;
}

// ───────────────────────── Agregador por segundo ─────────────────────────

export interface PressureConfig extends CascadeConfig {
  /** ventana móvil (s) de las medias de la cinta y del RMS del OFI (5–15 min) */
  windowS: number;
  /** valores mínimos en la ventana para dar un z-score (antes vale 0) */
  minSamples: number;
  /** cuánto se espera (ms de reloj de Binance) tras acabar un segundo antes de cerrarlo: las tres fuentes llegan con distinto retraso */
  graceMs: number;
  /** segundos que se miran hacia atrás (incluido el actual) para buscar una cascada de liquidaciones */
  liqWindowS: number;
}

export const DEFAULT_PRESSURE: PressureConfig = {
  windowS: 300,
  minSamples: 30,
  graceMs: 1500,
  liqWindowS: 10,
  minEvents: 3,
  minUsd: 100_000,
  dominance: 2,
};

interface Bucket {
  ofi: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  liqBuy: number;
  liqSell: number;
  liqBuyN: number;
  liqSellN: number;
  mid: number;
}

const emptyBucket = (mid: number): Bucket => ({ ofi: 0, trades: 0, buyVol: 0, sellVol: 0, liqBuy: 0, liqSell: 0, liqBuyN: 0, liqSellN: 0, mid });

/** Si el reloj salta más que esto (corte de datos), no se rellenan segundos vacíos: se salta */
const MAX_FILL_MS = 60_000;

const rd = (v: number, d: number) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

/**
 * Junta trades, lecturas del libro (OFI) y liquidaciones en una muestra por segundo. Las tres entradas llegan con retrasos distintos,
 * así que un segundo se cierra cuando el reloj de Binance (el mayor `time` visto en cualquier entrada) supera su final + `graceMs`.
 * Los segundos sin datos se emiten vacíos (cuentan como 0 en las medias: la cinta quieta también es información). Entradas de un
 * segundo ya cerrado se ignoran.
 */
export class PressureAggregator {
  private readonly buckets = new Map<number, Bucket>();
  private next = -1;
  private clock = 0;
  /** mid del ultimo segundo cerrado: los segundos sin lectura del libro lo heredan */
  private carryMid = 0;
  private readonly trades: RollingStats;
  private readonly volume: RollingStats;
  private readonly ofi: RollingStats;
  /** liquidaciones de los últimos `liqWindowS` segundos ya cerrados (para la cascada) */
  private readonly liqRecent: { buyN: number; buyUsd: number; sellN: number; sellUsd: number }[] = [];

  constructor(
    private readonly onSample: (s: PressureSample) => void,
    private readonly cfg: PressureConfig,
  ) {
    this.trades = new RollingStats(cfg.windowS);
    this.volume = new RollingStats(cfg.windowS);
    this.ofi = new RollingStats(cfg.windowS);
  }

  private bucket(time: number): Bucket | null {
    const s = Math.floor(time / 1000) * 1000;
    if (this.clock < time) this.clock = time;
    if (this.next < 0) this.next = s;
    if (s < this.next) return null; // ya cerrado
    let b = this.buckets.get(s);
    if (!b) this.buckets.set(s, (b = emptyBucket(0)));
    return b;
  }

  addTrade(time: number, quantity: number, isBuyerMaker: boolean): void {
    const b = this.bucket(time);
    if (b) {
      b.trades++;
      // isBuyerMaker = el comprador es maker = la agresión fue vendedora
      if (isBuyerMaker) b.sellVol += quantity;
      else b.buyVol += quantity;
    }
    this.advance();
  }

  /** Una lectura del libro: su OFI frente a la anterior (0 si es la primera) y el mid */
  addBook(time: number, ofi: number, mid: number): void {
    const b = this.bucket(time);
    if (b) {
      b.ofi += ofi;
      b.mid = mid;
    }
    this.advance();
  }

  /** Una liquidación: `side` BUY = compra forzada (se liquida un short), SELL = venta forzada (se liquida un long) */
  addLiquidation(time: number, side: "BUY" | "SELL", usd: number): void {
    const b = this.bucket(time);
    if (b) {
      if (side === "BUY") {
        b.liqBuy += usd;
        b.liqBuyN++;
      } else {
        b.liqSell += usd;
        b.liqSellN++;
      }
    }
    this.advance();
  }

  /** Cierra los segundos cuyo final + gracia ya pasó según el reloj visto */
  private advance(): void {
    if (this.next < 0) return;
    if (this.clock - this.next > MAX_FILL_MS) {
      // corte largo: lo anterior no se rellena con segundos vacíos
      const to = Math.floor((this.clock - this.cfg.graceMs) / 1000) * 1000 - 5000;
      for (const k of this.buckets.keys()) if (k < to) this.buckets.delete(k);
      this.next = Math.max(this.next, to);
    }
    while (this.next + 1000 + this.cfg.graceMs <= this.clock) {
      this.close(this.next);
      this.next += 1000;
    }
  }

  private close(s: number): void {
    const b = this.buckets.get(s) ?? emptyBucket(0);
    this.buckets.delete(s);
    const vol = b.buyVol + b.sellVol;
    const { minSamples } = this.cfg;
    // z-score frente a la ventana de los segundos ANTERIORES (el actual no se mide contra sí mismo)
    const tradesZ = this.trades.z(b.trades, minSamples);
    const volZ = this.volume.z(vol, minSamples);
    const ofiZ = this.ofi.scaled(b.ofi, minSamples);
    this.trades.push(b.trades);
    this.volume.push(vol);
    this.ofi.push(b.ofi);

    this.liqRecent.push({ buyN: b.liqBuyN, buyUsd: b.liqBuy, sellN: b.liqSellN, sellUsd: b.liqSell });
    if (this.liqRecent.length > this.cfg.liqWindowS) this.liqRecent.shift();
    const w = this.liqRecent.reduce<LiqWindow>(
      (a, x) => ({ buyN: a.buyN + x.buyN, buyUsd: a.buyUsd + x.buyUsd, sellN: a.sellN + x.sellN, sellUsd: a.sellUsd + x.sellUsd }),
      { buyN: 0, buyUsd: 0, sellN: 0, sellUsd: 0 },
    );
    const cascade = detectCascade(w, this.cfg);

    const mid = b.mid || this.carryMid;
    this.carryMid = mid;
    this.onSample({
      time: s,
      mid,
      ofi: rd(b.ofi, 4),
      ofiZ: rd(ofiZ, 2),
      trades: b.trades,
      buyVol: rd(b.buyVol, 4),
      sellVol: rd(b.sellVol, 4),
      tradesZ: rd(tradesZ, 2),
      volZ: rd(volZ, 2),
      liqBuy: Math.round(b.liqBuy),
      liqSell: Math.round(b.liqSell),
      cascade,
    });
  }
}
