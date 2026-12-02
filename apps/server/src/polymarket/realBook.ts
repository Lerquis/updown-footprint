import { EventEmitter } from "node:events";
import type { PmSide } from "@updown/protocol";
import { orderEvent, parseCancel, parsePost } from "./makerProbe.js";

/**
 * Ordenes maker REALES en reposo (docs/features/live-trading.md, ADR 0022). Es lo que usa `LiveTrader` (A/C en modo maker):
 * coloca ordenes limite post-only, sigue sus ejecuciones por el canal de usuario y las cancela. No decide nada: quien lo usa dice que
 * poner y cuando cancelar. Reglas de seguridad:
 *  - como mucho `maxLive` ordenes vivas a la vez (una mas se rechaza sin enviar);
 *  - una cancelacion se reintenta una vez; si sigue sin cancelarse (y no se ejecuto), `alarm`: quien lo usa debe apagarse;
 *  - cancelar una orden que aun se esta enviando espera a conocer su id y la cancela enseguida;
 *  - `cancelAll` no deja nada vivo (se llama al apagar, al cambiar de market y al caer el canal de usuario).
 */

export interface PostResult {
  status: number;
  text: string;
  ms: number;
  sentAt: number;
  signMs: number;
}
export interface CancelResult {
  status: number;
  text: string;
  ms: number;
  sentAt: number;
}

/** Lo que RealBook necesita del que firma y envia (LiveTrader) */
export interface RealOrderPort {
  post(token: string, side: "buy" | "sell", price: number, size: number): Promise<PostResult>;
  cancel(orderId: string): Promise<CancelResult>;
}

export type RealResult = "filled" | "partial" | "unfilled" | "rejected" | "error";

export interface RealOrder {
  /** id del que la pide (id de la orden en papel o de la senal); unico */
  key: string;
  /** id de la orden en Polymarket; null mientras se envia o si se rechazo */
  id: string | null;
  token: string;
  side: PmSide;
  action: "buy" | "sell";
  price: number;
  size: number;
  /** tokens ejecutados */
  filled: number;
  state: "posting" | "live" | "cancelling" | "done";
  /** envio de POST /order y su respuesta (reloj de Binance), duracion de la ida y vuelta y de la firma */
  sentAt: number | null;
  respondedAt: number | null;
  postMs: number | null;
  signMs: number | null;
  /** primera ejecucion (llegada del evento, reloj de Binance) */
  firstFillAt: number | null;
  cancelReason: string | null;
  result: RealResult | null;
  error: string | null;
}

export interface RealBookEvents {
  /** ejecucion (incremento) de una orden: `shares` nuevos, `at` = llegada del evento (reloj de Binance) */
  fill: [RealOrder, number, number];
  /** la orden termino (llena, cancelada, rechazada o con error) */
  done: [RealOrder];
  /** algo que exige parar: una orden que no se pudo cancelar */
  alarm: [string];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Partes de un evento `trade` del canal de usuario en las que participan ordenes nuestras como maker (id de la orden y tokens) */
export function tradeParts(ev: unknown): { tradeId: string; parts: { orderId: string; shares: number }[] } | null {
  const e = ev as { event_type?: string; id?: string; maker_orders?: { order_id?: string; matched_amount?: unknown }[] } | null;
  if (!e || e.event_type !== "trade" || !Array.isArray(e.maker_orders)) return null;
  const parts = e.maker_orders.filter((o) => o.order_id).map((o) => ({ orderId: o.order_id!, shares: Number(o.matched_amount) || 0 }));
  return parts.length ? { tradeId: String(e.id ?? ""), parts } : null;
}

interface Track {
  tradeIds: Set<string>;
  tradeSum: number;
  /** size_matched acumulado de los eventos de orden */
  matched: number;
}

export class RealBook extends EventEmitter<RealBookEvents> {
  private readonly orders = new Map<string, RealOrder>();
  private readonly byId = new Map<string, RealOrder>();
  private readonly track = new Map<string, Track>();
  /** ejecuciones de ordenes cuyo id aun no conocemos (el evento llega antes que la respuesta HTTP) */
  private readonly early = new Map<string, Track>();
  private readonly wantCancel = new Map<string, string>();
  private readonly waiters = new Map<string, (() => void)[]>();

  constructor(
    private readonly port: RealOrderPort,
    private readonly now: () => number,
    readonly maxLive = 4,
  ) {
    super();
  }

  get(key: string): RealOrder | undefined {
    return this.orders.get(key);
  }

  /** Ordenes aun no terminadas */
  live(): RealOrder[] {
    return [...this.orders.values()].filter((o) => o.state !== "done");
  }

  /** Tokens que faltan por ejecutar de las ordenes vivas (para reservar importe y posicion) */
  remaining(o: RealOrder): number {
    return Math.max(0, o.size - o.filled);
  }

  /** Resuelve cuando la orden termina (o pasados `timeoutMs`: devuelve false). */
  waitDone(key: string, timeoutMs: number): Promise<boolean> {
    const o = this.orders.get(key);
    if (!o || o.state === "done") return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      const list = this.waiters.get(key) ?? [];
      list.push(() => {
        clearTimeout(t);
        resolve(true);
      });
      this.waiters.set(key, list);
    });
  }

  /** Coloca una orden post-only. Siempre devuelve la orden (con `result` rejected/error y `state: done` si no quedo viva). */
  async place(key: string, token: string, side: PmSide, action: "buy" | "sell", price: number, size: number): Promise<RealOrder> {
    const o: RealOrder = {
      key, id: null, token, side, action, price, size, filled: 0, state: "posting",
      sentAt: null, respondedAt: null, postMs: null, signMs: null, firstFillAt: null, cancelReason: null, result: null, error: null,
    };
    if (this.orders.has(key)) {
      o.state = "done";
      o.result = "rejected";
      o.error = "orden duplicada";
      return o;
    }
    if (this.live().length >= this.maxLive) {
      o.state = "done";
      o.result = "rejected";
      o.error = `tope de ${this.maxLive} ordenes vivas`;
      this.orders.set(key, o);
      this.finish(o);
      return o;
    }
    this.orders.set(key, o);
    if (this.orders.size > 300) {
      for (const [k, v] of this.orders) {
        if (v.state === "done") {
          this.orders.delete(k);
          if (v.id) {
            this.byId.delete(v.id);
            this.track.delete(v.id);
          }
        }
        if (this.orders.size <= 200) break;
      }
    }
    try {
      const post = await this.port.post(token, action, price, size);
      o.sentAt = post.sentAt;
      o.respondedAt = this.now();
      o.postMs = post.ms;
      o.signMs = post.signMs;
      const p = parsePost(post.text);
      if (!p.orderId || p.error) {
        o.result = "rejected";
        o.error = p.error ?? `HTTP ${post.status}`;
        this.finish(o);
        return o;
      }
      o.id = p.orderId;
      o.state = "live";
      this.byId.set(o.id, o);
      // ejecuciones que llegaron antes que la respuesta
      const early = this.early.get(o.id);
      if (early) {
        this.early.delete(o.id);
        this.track.set(o.id, early);
        this.applyFills(o, Math.max(early.tradeSum, early.matched));
      }
      const why = this.wantCancel.get(key);
      if (why !== undefined && o.state === "live") void this.cancel(key, why);
    } catch (e) {
      o.result = "error";
      o.error = e instanceof Error ? e.message : String(e);
      this.finish(o);
    }
    return o;
  }

  /** Cancela una orden. Si aun se esta enviando, se cancela en cuanto se conozca su id. */
  async cancel(key: string, reason: string): Promise<void> {
    const o = this.orders.get(key);
    if (!o || o.state === "done" || o.state === "cancelling") return;
    if (o.state === "posting") {
      this.wantCancel.set(key, reason);
      return;
    }
    o.state = "cancelling";
    o.cancelReason ??= reason;
    const id = o.id!;
    // el estado puede cambiar durante los await (ejecucion total, CANCELLATION del canal de usuario)
    const done = () => (o.state as RealOrder["state"]) === "done";
    try {
      let pc = parseCancel((await this.port.cancel(id)).text, id);
      if (!pc.ok && !/match|fill/i.test(pc.error ?? "")) {
        await sleep(300);
        if (done()) return;
        pc = parseCancel((await this.port.cancel(id)).text, id);
      }
      if (done()) return;
      // "no cancelada porque se ejecuto / ya no existe" tambien deja la orden sin vida
      if (pc.ok || /match|fill|not found|no such|already|canceled|cancelled/i.test(pc.error ?? "")) {
        this.finish(o);
      } else {
        o.state = "live";
        o.error = `cancelacion: ${pc.error}`;
        this.emit("alarm", `no se pudo cancelar ${id}: ${pc.error}`);
      }
    } catch (e) {
      if (done()) return;
      o.state = "live";
      o.error = `cancelacion: ${e instanceof Error ? e.message : e}`;
      this.emit("alarm", `no se pudo cancelar ${id}: ${o.error}`);
    }
  }

  /** Cancela todo lo vivo y espera. */
  async cancelAll(reason: string): Promise<void> {
    await Promise.all(this.live().map((o) => this.cancel(o.key, reason)));
  }

  /** Evento del canal de usuario: ejecuciones (trade) y cancelaciones (order). */
  onUser(ev: unknown): void {
    const t = tradeParts(ev);
    if (t) {
      for (const part of t.parts) {
        const o = this.byId.get(part.orderId);
        const tr = o ? this.trackOf(part.orderId) : this.earlyOf(part.orderId);
        if (t.tradeId && tr.tradeIds.has(t.tradeId)) continue; // el mismo trade llega de nuevo al pasar a MINED / CONFIRMED
        tr.tradeIds.add(t.tradeId);
        tr.tradeSum += part.shares;
        if (o) this.applyFills(o, Math.max(tr.tradeSum, tr.matched));
      }
    }
    const e = orderEvent(ev);
    if (e) {
      const o = this.byId.get(e.id);
      if (e.matched !== null) {
        const tr = o ? this.trackOf(e.id) : this.earlyOf(e.id);
        if (e.matched > tr.matched) {
          tr.matched = e.matched;
          if (o) this.applyFills(o, Math.max(tr.tradeSum, tr.matched));
        }
      }
      // cancelada por Polymarket (p. ej. al cerrar el market)
      if (o && e.type === "CANCELLATION" && o.state !== "done") this.finish(o);
    }
  }

  private trackOf(id: string): Track {
    let t = this.track.get(id);
    if (!t) this.track.set(id, (t = { tradeIds: new Set(), tradeSum: 0, matched: 0 }));
    return t;
  }

  private earlyOf(id: string): Track {
    let t = this.early.get(id);
    if (!t) {
      this.early.set(id, (t = { tradeIds: new Set(), tradeSum: 0, matched: 0 }));
      if (this.early.size > 100) this.early.delete(this.early.keys().next().value!);
    }
    return t;
  }

  /** Sube lo ejecutado de la orden hasta `total` (acumulado) y emite el incremento. */
  private applyFills(o: RealOrder, total: number): void {
    const next = Math.min(o.size, Math.round(total * 1e6) / 1e6);
    const delta = Math.round((next - o.filled) * 1e6) / 1e6;
    if (delta <= 1e-9) return;
    o.filled = next;
    const at = this.now();
    o.firstFillAt ??= at;
    this.emit("fill", o, delta, at);
    if (o.size - o.filled <= 1e-6 && o.state !== "done") this.finish(o);
  }

  private finish(o: RealOrder): void {
    if (o.state === "done") return;
    o.state = "done";
    if (!o.result) o.result = o.filled >= o.size - 1e-6 ? "filled" : o.filled > 0 ? "partial" : "unfilled";
    this.wantCancel.delete(o.key);
    this.emit("done", o);
    for (const w of this.waiters.get(o.key) ?? []) w();
    this.waiters.delete(o.key);
  }
}
