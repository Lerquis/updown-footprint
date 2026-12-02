import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { UpstreamState } from "@updown/protocol";

/** Payload crudo de Binance futures <symbol>@forceOrder (orden de liquidación) */
interface RawForceOrder {
  e: "forceOrder";
  E: number;
  o: {
    s: string;
    /** SELL = se liquida un long (venta forzada) · BUY = se liquida un short (compra forzada) */
    S: "BUY" | "SELL";
    /** precio medio de ejecución */
    ap: string;
    /** precio de la orden */
    p: string;
    /** cantidad ejecutada acumulada */
    z: string;
    /** cantidad de la orden */
    q: string;
    /** hora de la orden (reloj de Binance) */
    T: number;
  };
}

/** Liquidación normalizada: el frontend y los agregadores nunca ven el payload crudo */
export interface Liquidation {
  symbol: string;
  /** BUY = compra forzada (se liquida un short, empuja al alza) · SELL = venta forzada (se liquida un long, empuja a la baja) */
  side: "BUY" | "SELL";
  price: number;
  quantity: number;
  /** precio × cantidad, en USD */
  usd: number;
  /** reloj de Binance */
  time: number;
}

/** Traduce un mensaje crudo; null si no es una liquidación utilizable. Pura (prueba en `pressure.test.ts`). */
export function parseForceOrder(m: unknown): Liquidation | null {
  const r = m as Partial<RawForceOrder> | null;
  if (!r || r.e !== "forceOrder" || !r.o) return null;
  const o = r.o;
  if (o.S !== "BUY" && o.S !== "SELL") return null;
  const price = Number(o.ap) > 0 ? Number(o.ap) : Number(o.p);
  // `z` es lo ejecutado; si llega a 0 se usa la cantidad de la orden (el stream emite la orden ya ejecutada, FILLED)
  const quantity = Number(o.z) > 0 ? Number(o.z) : Number(o.q);
  const time = Number(o.T) || Number(r.E);
  if (!(price > 0) || !(quantity > 0) || !(time > 0)) return null;
  return { symbol: o.s, side: o.S, price, quantity, usd: price * quantity, time };
}

export interface LiquidationClientEvents {
  liquidation: [Liquidation];
  state: [UpstreamState];
}

/**
 * Stream de liquidaciones de futuros USDⓈ-M (`<symbol>@forceOrder`), solo por la ruta /market. Binance emite como máximo una por
 * segundo y símbolo, y en un mercado tranquilo pueden pasar minutos sin ninguna: por eso NO hay vigilante de silencio (a diferencia de
 * `AggTradeClient`); solo reconexión exponencial.
 */
export class LiquidationClient extends EventEmitter<LiquidationClientEvents> {
  private ws?: WebSocket;
  private attempt = 0;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  state: UpstreamState = "connecting";

  constructor(
    private readonly baseUrl: string,
    private readonly symbol: string,
    private readonly tag = "futures:liquidations",
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }

  private setState(s: UpstreamState) {
    if (this.state === s) return;
    this.state = s;
    this.emit("state", s);
  }

  private connect() {
    const url = `${this.baseUrl}/${this.symbol}@forceOrder`;
    this.setState(this.attempt === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on("open", () => {
      this.attempt = 0;
      this.setState("connected");
      console.log(`[${this.tag}] connected ${url}`);
    });
    ws.on("message", (data) => {
      try {
        const liq = parseForceOrder(JSON.parse(data.toString()));
        if (liq) this.emit("liquidation", liq);
      } catch (err) {
        console.error(`[${this.tag}] bad message`, err);
      }
    });
    ws.on("error", (err) => console.error(`[${this.tag}] error`, err.message));
    ws.on("close", () => {
      if (this.stopped || ws !== this.ws) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.attempt++);
      this.setState("reconnecting");
      console.warn(`[${this.tag}] closed, retry in ${delay}ms`);
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }
}
