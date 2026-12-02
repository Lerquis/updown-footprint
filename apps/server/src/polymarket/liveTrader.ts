import { EventEmitter } from "node:events";
import { timingSafeEqual, createHash } from "node:crypto";
import { OrderBuilder, OrderType, orderToJsonV2, Side, SignatureTypeV2 } from "@polymarket/clob-client-v2";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import type { LiveEngine, LiveExecution, LiveSizing, LiveTrade, LiveTradingState, PmMarket, PmSide, PmSignal, UpstreamState } from "@updown/protocol";
import { ClobH2 } from "./clobConnection.js";
import { ReconnectingWs } from "./reconnectingWs.js";
import { l2Headers, responseDetail, type ClobCreds } from "./latency.js";
import { makerPrice } from "./makerProbe.js";
import { RealBook, type RealOrder } from "./realBook.js";

/**
 * Compras/ventas REALES siguiendo al motor elegido, A o C (docs/features/live-trading.md). Solo actua si:
 *  - hay clave privada y contrasena configuradas (si no, `enabled` es false y nunca firma nada),
 *  - el interruptor esta activado para el market en curso (se apaga solo al cambiar de market),
 *  - la senal es del motor elegido al activar y de ese mismo market.
 * Importe: proporcional (paper x scale) o el minimo (max(1 USDC, 5 tokens al precio de la senal)).
 * La hora exacta de cada ejecucion llega por el canal de usuario de Polymarket (evento `trade`, `timestamp` en ms) y se
 * reenvia la operacion con `matchedAt`.
 * Importe = paper x `scale` (1/5) entre `minUsd` y `maxUsd`, con tope `maxMarketUsd` por market. Orden FAK con precio
 * limite senal ± `slippage` (por defecto sin limite: 0.99 / 0.01; el importe en USDC sigue acotado). Firma local (OrderBuilder) y envio por la conexion
 * HTTP/2 caliente. La sonda de latencia sigue aparte y sigue firmada con ceros (latency.ts).
 *
 * Ejecucion MAKER (docs/features/live-trading.md, ADR 0022): en vez de FAK, A y C pueden dejar una orden limite post-only (mejor bid + 1
 * tick) que se cancela a los `makerTtlMs` si no se lleno (las ventas no llenadas terminan como taker). Las ordenes vivas las gestiona
 * `RealBook` (tope de vivas, cancelacion con reintento y alarma). Al apagar el interruptor, cambiar de market, apagar el servidor o caer el canal de usuario se
 * cancela todo lo que haya en el libro.
 */

export interface LiveTraderConfig {
  clobUrl: string;
  creds: ClobCreds;
  /** clave privada de la EOA firmante (PM_WALLET_PRIVATE_KEY); vacia = desactivado */
  privateKey: string;
  /** contrasena del interruptor (TRADING_PASSWORD); vacia = desactivado */
  password: string;
  /** real = paper x scale */
  scale: number;
  minUsd: number;
  maxUsd: number;
  /** tope de compras reales por market (USDC) */
  maxMarketUsd: number;
  /** tolerancia de precio frente a la senal (0.02 = 2c) */
  slippage: number;
  /** tick del market (BTC 5m: 0.01) */
  tick: number;
  /** minimo de tokens por orden en Polymarket (BTC 5m: 5): una compra menor no se podria vender */
  minShares: number;
  timeoutMs?: number;
  /** canal de usuario de Polymarket (wss://ws-subscriptions-clob.polymarket.com/ws/user); vacio = no se conecta */
  userWsUrl?: string;
  /**
   * antiguedad maxima de una senal de COMPRA al empezar a ejecutarla (ms desde `signalTime`); si se supera, se omite (precio ya viejo).
   * 0 = sin tope. Las ventas se ejecutan siempre (omitirlas dejaria la posicion abierta).
   */
  maxSignalAgeMs?: number;
  /** ejecucion maker de A y C: cuanto vive la orden antes de cancelarse (ms) */
  makerTtlMs?: number;
  /** ordenes maker vivas a la vez (tope duro) */
  maxLiveOrders?: number;
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Precio limite: compra = senal + tolerancia redondeado hacia arriba al tick (max 1 - tick); venta = senal - tolerancia hacia abajo (min tick). */
export function limitPriceFor(action: "buy" | "sell", signalPrice: number, slippage: number, tick: number): number {
  const steps = (action === "buy" ? signalPrice + slippage : signalPrice - slippage) / tick;
  const n = action === "buy" ? Math.ceil(round(steps, 6)) : Math.floor(round(steps, 6));
  return round(Math.min(1 - tick, Math.max(tick, n * tick)), 6);
}

/**
 * USDC reales de una compra: paper x scale, subido al minimo de Polymarket (>= minUsd y >= minShares tokens al precio de la
 * senal, para poder venderlos despues) y con tope maxUsd y lo que quede del tope por market. null si no cabe.
 * Se usa el precio de la senal y no el limite: sin limite (0.99) el minimo seria siempre ~5 USDC.
 */
export function realBuyUsd(paperUsd: number, signalPrice: number, c: Pick<LiveTraderConfig, "scale" | "minUsd" | "maxUsd" | "minShares">, remainingUsd: number): number | null {
  const min = Math.max(c.minUsd, c.minShares * signalPrice);
  const usd = Math.min(Math.max(paperUsd * c.scale, min), c.maxUsd, remainingUsd);
  return usd + 1e-9 < min ? null : round(usd, 2);
}

/** Importes de la respuesta del CLOB: decimales ("4.98") o enteros de 6 decimales ("4980000"). Para ordenes de <= 10 USDC un entero >= 100000 solo puede ser de 6 decimales. */
export function parseClobAmount(v: unknown): number {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!s) return 0;
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return !s.includes(".") && n >= 100_000 ? n / 1e6 : n;
}

interface OrderResponse {
  success?: boolean;
  orderID?: string;
  status?: string;
  makingAmount?: string;
  takingAmount?: string;
  errorMsg?: string;
  error?: string;
}

/** Resultado de una respuesta del CLOB a una orden de `action`: cuanto se ejecuto y a que precio. */
export function evaluateFill(
  action: "buy" | "sell",
  signalPrice: number,
  httpStatus: number,
  body: OrderResponse | null,
): Pick<LiveTrade, "status" | "filledShares" | "filledUsd" | "avgPrice" | "slippage" | "orderId" | "detail"> {
  const detail = body?.errorMsg || body?.error || null;
  if (!body || httpStatus >= 300 || body.success === false) {
    return { status: "rejected", filledShares: 0, filledUsd: 0, avgPrice: null, slippage: null, orderId: body?.orderID || null, detail: detail ?? `HTTP ${httpStatus}` };
  }
  const making = parseClobAmount(body.makingAmount);
  const taking = parseClobAmount(body.takingAmount);
  // compra: das USDC (making) y recibes tokens (taking) · venta: das tokens (making) y recibes USDC (taking)
  const filledShares = round(action === "buy" ? taking : making, 6);
  const filledUsd = round(action === "buy" ? making : taking, 6);
  const avgPrice = filledShares > 0 ? round(filledUsd / filledShares, 6) : null;
  const slippage = avgPrice === null ? null : round(action === "buy" ? avgPrice - signalPrice : signalPrice - avgPrice, 6);
  const st = (body.status ?? "").toLowerCase();
  const status = filledShares > 0 ? "matched" : st === "delayed" ? "delayed" : "unmatched";
  return { status, filledShares, filledUsd, avgPrice, slippage, orderId: body.orderID || null, detail };
}

/**
 * Evento `trade` del canal de usuario -> (id de nuestra orden, instante de ejecucion en ms). Nuestras ordenes son taker
 * (`taker_order_id`); `timestamp` va en ms (`match_time` solo en segundos). null si no es un trade utilizable.
 */
export function tradeEventMatch(ev: unknown): { orderId: string; at: number; status: string } | null {
  const e = ev as { event_type?: string; taker_order_id?: string; timestamp?: string | number; match_time?: string | number; status?: string } | null;
  if (!e || e.event_type !== "trade" || !e.taker_order_id) return null;
  let at = Number(e.timestamp);
  if (!Number.isFinite(at) || at <= 0) at = Number(e.match_time) * 1000;
  if (!Number.isFinite(at) || at <= 0) return null;
  if (at < 1e12) at *= 1000; // por si viniera en segundos
  // el mismo trade llega varias veces al cambiar de estado: MATCHED -> MINED -> CONFIRMED (o RETRYING / FAILED)
  return { orderId: e.taker_order_id, at, status: String(e.status ?? "").toUpperCase() };
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const EMPTY_POS = (): Record<PmSide, { shares: number; costUsd: number }> => ({ up: { shares: 0, costUsd: 0 }, down: { shares: 0, costUsd: 0 } });

interface LiveTraderEvents {
  state: [LiveTradingState];
  trade: [LiveTrade];
  /** cada evento crudo del canal de usuario (ordenes y trades propios), para el check maker */
  user: [unknown];
}

/** Resultado crudo de una peticion al CLOB con sus tiempos (reloj de Binance) */
export interface ClobCall {
  status: number;
  text: string;
  /** ida y vuelta (ms) */
  ms: number;
  sentAt: number;
  respondedAt: number;
}

export class LiveTrader extends EventEmitter<LiveTraderEvents> {
  readonly trades: LiveTrade[] = [];
  private armedSlug: string | null = null;
  private engine: LiveEngine = "c";
  private sizing: LiveSizing = "scaled";
  private user: ReconnectingWs | null = null;
  /** ejecuciones que llegaron por el canal antes que la respuesta HTTP: orderId -> ms */
  private earlyMatches = new Map<string, number>();
  /** confirmaciones (CONFIRMED) que llegaron antes que la respuesta HTTP: orderId -> llegada (reloj de Binance) */
  private earlyConfirms = new Map<string, number>();
  private currentSlug: string | null = null;
  private position = EMPTY_POS();
  private spentUsd = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly builder: OrderBuilder | null = null;
  private readonly h2: ClobH2 | null = null;
  private execution: LiveExecution = "taker";
  /** ordenes maker reales en reposo (null si no hay clave) */
  private readonly book: RealBook | null = null;
  private keepAlive: NodeJS.Timeout | null = null;
  readonly disabledReason: string | null;

  constructor(
    private readonly c: LiveTraderConfig,
    /** reloj de Binance */
    private readonly now: () => number,
    /** mejor bid / ask de un token (libro de Polymarket); para la ejecucion maker de A y C */
    private readonly quote: (token: string) => { bid: number | null; ask: number | null } = () => ({ bid: null, ask: null }),
  ) {
    super();
    const k = c.privateKey.trim();
    const missing = [
      !k && "PM_WALLET_PRIVATE_KEY",
      !c.password && "TRADING_PASSWORD",
      !(c.creds.apiKey && c.creds.secret && c.creds.passphrase) && "credenciales CLOB",
      !c.creds.address && "PM_SIGNER_ADDRESS",
      !c.creds.funder && "PM_FUNDER_ADDRESS",
    ].filter(Boolean);
    this.disabledReason = missing.length ? `falta ${missing.join(", ")}` : null;
    if (this.disabledReason) return;
    const account = privateKeyToAccount((k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`);
    if (account.address.toLowerCase() !== c.creds.address.toLowerCase()) {
      // la clave no es la del firmante de la API key: Polymarket rechazaria todo
      this.disabledReason = `la clave privada es de ${account.address}, no de PM_SIGNER_ADDRESS`;
      return;
    }
    const signer = createWalletClient({ account, chain: polygon, transport: http() });
    this.builder = new OrderBuilder(signer as never, 137, SignatureTypeV2.POLY_PROXY, c.creds.funder);
    this.h2 = new ClobH2(new URL(c.clobUrl).origin, c.timeoutMs ?? 5000);
    this.book = new RealBook(
      { post: (token, side, price, size) => this.postLimitOrder(token, side, price, size), cancel: (id) => this.cancelOrder(id) },
      now,
      c.maxLiveOrders ?? 4,
    );
    this.book.on("fill", (o, shares, at) => this.onBookFill(o, shares, at));
    this.book.on("done", (o) => this.onBookDone(o));
    this.book.on("alarm", (msg) => {
      console.error(`[live] !!! ${msg}`);
      if (this.armedSlug) this.disarm("una orden no se pudo cancelar");
    });
  }

  get enabled(): boolean {
    return this.disabledReason === null;
  }

  start(): void {
    if (!this.h2) return;
    void this.h2.ensure().catch(() => {});
    this.keepAlive = setInterval(() => void this.h2!.ping().catch(() => {}), 5000);
    if (this.c.userWsUrl) {
      const { apiKey, secret, passphrase } = this.c.creds;
      this.user = new ReconnectingWs("pm-user", this.c.userWsUrl, () => [{ auth: { apiKey, secret, passphrase }, type: "user" }], 10_000);
      this.user.on("message", (m) => {
        for (const ev of Array.isArray(m) ? m : [m]) {
          const hit = tradeEventMatch(ev);
          if (hit) this.onMatch(hit.orderId, hit.at, hit.status);
          this.book?.onUser(ev);
          this.emit("user", ev);
        }
      });
      this.user.on("state", (st) => {
        // sin canal de usuario no vemos las ejecuciones de las ordenes en reposo: se retiran y se apaga
        if (st !== "connected" && this.book?.live().length) {
          console.error("[live] canal de usuario caido con ordenes en el libro: se cancelan");
          void this.book.cancelAll("canal de usuario caido");
          if (this.armedSlug) this.disarm("canal de usuario caido");
        }
        this.emit("state", this.state());
      });
      this.user.start();
    }
  }

  /** Canal de usuario conectado (sin el no se ven las ejecuciones de las ordenes en reposo). Sobrescribible en las pruebas. */
  protected userConnected(): boolean {
    return this.user?.state === "connected";
  }

  /** Cancela lo que haya en el libro (esperando, como mucho 3 s) y cierra las conexiones. */
  async stop(): Promise<void> {
    if (this.keepAlive) clearInterval(this.keepAlive);
    if (this.book?.live().length) {
      await Promise.race([this.book.cancelAll("apagado del servidor"), new Promise((r) => setTimeout(r, 3000))]);
      const left = this.book.live().length;
      if (left) console.error(`[live] !!! ${left} ordenes pueden seguir en el libro tras apagar`);
    }
    this.user?.stop();
    this.h2?.close();
  }

  /**
   * Evento `trade` de una de nuestras ordenes (canal de usuario): hora de ejecucion (`at`, reloj de Polymarket) y, con estado
   * CONFIRMED, llegada de la confirmacion (reloj de Binance). Si la respuesta HTTP aun no llego, se guarda para luego.
   */
  private onMatch(orderId: string, at: number, status = "") {
    const confirmedAt = status === "CONFIRMED" ? this.now() : null;
    const t = this.trades.find((x) => x.orderId === orderId);
    if (!t) {
      const prev = this.earlyMatches.get(orderId);
      if (prev === undefined || at < prev) this.earlyMatches.set(orderId, at);
      if (confirmedAt !== null && !this.earlyConfirms.has(orderId)) this.earlyConfirms.set(orderId, confirmedAt);
      for (const m of [this.earlyMatches, this.earlyConfirms]) if (m.size > 100) m.delete(m.keys().next().value!);
      return;
    }
    let changed = false;
    // una orden puede casar en varios trades: la primera ejecucion es la que cuenta
    if (t.matchedAt === null || at < t.matchedAt) {
      t.matchedAt = at;
      changed = true;
    }
    // y la primera confirmacion
    if (confirmedAt !== null && t.confirmedAt === null) {
      t.confirmedAt = confirmedAt;
      changed = true;
    }
    if (changed) this.emit("trade", { ...t });
  }

  /** Canal de usuario conectado (el check maker lo usa para medir la confirmacion) */
  get userStream(): UpstreamState {
    return this.user?.state ?? "connecting";
  }

  /**
   * Orden LIMITE post-only (GTC) firmada en local y enviada por la conexion caliente: si fuera a ejecutarse al instante, Polymarket
   * la rechaza. Solo la usa el check maker (makerProbe.ts). `signMs` = firma + cabeceras.
   */
  async postLimitOrder(token: string, side: "buy" | "sell", price: number, size: number): Promise<ClobCall & { signMs: number }> {
    if (!this.builder || !this.h2) throw new Error(`firma no disponible: ${this.disabledReason ?? "sin clave"}`);
    const t0 = performance.now();
    const signed = await this.builder.buildOrder(
      { tokenID: token, price, size, side: side === "buy" ? Side.BUY : Side.SELL },
      { tickSize: String(this.c.tick) as never, negRisk: false },
      2,
    );
    const body = JSON.stringify(orderToJsonV2(signed as never, this.c.creds.apiKey, OrderType.GTC, true));
    const headers = { ...l2Headers(this.c.creds, "POST", "/order", body), "content-type": "application/json" };
    const signMs = round(performance.now() - t0, 2);
    const sentAt = this.now();
    const r = await this.h2.request("POST", "/order", headers, body);
    return { status: r.status, text: r.text, ms: round(r.ms, 1), sentAt, respondedAt: this.now(), signMs };
  }

  /** Cancela una orden (DELETE /order) por la conexion caliente. */
  async cancelOrder(orderId: string): Promise<ClobCall> {
    if (!this.h2) throw new Error(`firma no disponible: ${this.disabledReason ?? "sin clave"}`);
    const body = JSON.stringify({ orderID: orderId });
    const headers = { ...l2Headers(this.c.creds, "DELETE", "/order", body), "content-type": "application/json" };
    const sentAt = this.now();
    const r = await this.h2.request("DELETE", "/order", headers, body);
    return { status: r.status, text: r.text, ms: round(r.ms, 1), sentAt, respondedAt: this.now() };
  }

  state(): LiveTradingState {
    const { scale, minUsd, maxUsd, maxMarketUsd, slippage } = this.c;
    return {
      enabled: this.enabled,
      disabledReason: this.disabledReason,
      armedSlug: this.armedSlug,
      engine: this.engine,
      sizing: this.sizing,
      execution: this.execution,
      openOrders: this.book?.live().length ?? 0,
      makerTtlMs: this.c.makerTtlMs ?? 3000,
      userStream: this.user?.state ?? "connecting",
      currentSlug: this.currentSlug,
      limits: { scale, minUsd, maxUsd, maxMarketUsd, slippage },
      position: { up: { ...this.position.up }, down: { ...this.position.down } },
      spentUsd: round(this.spentUsd, 6),
    };
  }

  checkPassword(given: string | undefined): boolean {
    if (!this.c.password || !given) return false;
    return timingSafeEqual(sha(given), sha(this.c.password));
  }

  /** Activa/desactiva para el market en curso (con el motor y el modo de importe elegidos). Devuelve un error legible o null. */
  setArmed(slug: string, armed: boolean, opts: { engine?: LiveEngine; sizing?: LiveSizing; execution?: LiveExecution } = {}): string | null {
    if (opts.engine === "a" || opts.engine === "c" || opts.engine === "o") this.engine = opts.engine;
    if (opts.sizing === "scaled" || opts.sizing === "min") this.sizing = opts.sizing;
    if (opts.execution === "taker" || opts.execution === "maker") this.execution = opts.execution;
    if (!armed) {
      if (this.armedSlug) this.disarm("apagado por el usuario");
      else this.emit("state", this.state());
      return null;
    }
    if (!this.enabled) return `compras reales desactivadas: ${this.disabledReason}`;
    if (!this.currentSlug || slug !== this.currentSlug) return "solo se puede activar en el market en curso";
    if (this.armedSlug !== slug) {
      this.armedSlug = slug;
      this.position = EMPTY_POS();
      this.spentUsd = 0;
      this.trades.length = 0;
      console.log(`[live] ACTIVADO en ${slug} (motor ${this.engine.toUpperCase()}, importe ${this.sizing}, ejecucion ${this.execution})`);
    }
    this.emit("state", this.state());
    return null;
  }

  private disarm(why: string) {
    console.log(`[live] desactivado (${why}) en ${this.armedSlug}`);
    this.armedSlug = null;
    // nada de ordenes en el libro sin interruptor
    void this.book?.cancelAll(why);
    this.emit("state", this.state());
  }

  /** Cambio de market en curso: si estaba activado en otro, se apaga (funciona solo por market). */
  onMarket(current: PmMarket | null): void {
    const slug = current?.slug ?? null;
    if (slug === this.currentSlug) return;
    this.currentSlug = slug;
    // las ordenes en reposo del market que termino se retiran siempre (esten o no activadas)
    void this.book?.cancelAll("termino el market");
    if (this.armedSlug && this.armedSlug !== slug) this.disarm("termino el market");
    else this.emit("state", this.state());
  }

  /**
   * Senales de un motor en un paso: solo cuentan las del motor elegido. Se ejecutan en serie y en orden (una venta necesita la
   * posicion que dejo la compra anterior). `decidedAt` = instante del paso (reloj de Binance).
   */
  onSignals(engine: LiveEngine, signals: PmSignal[], market: PmMarket | null, decidedAt: number = this.now()): void {
    if (engine !== this.engine || !this.armedSlug || !market || market.slug !== this.armedSlug) return;
    for (const s of signals) {
      if (s.slug !== this.armedSlug) continue;
      this.queue = this.queue.then(() => this.execute(s, market, engine, decidedAt)).catch((e) => console.error(`[live] ${e instanceof Error ? e.message : e}`));
    }
  }

  private record(t: LiveTrade) {
    if (t.orderId && this.earlyMatches.has(t.orderId)) {
      t.matchedAt = this.earlyMatches.get(t.orderId)!;
      this.earlyMatches.delete(t.orderId);
    }
    if (t.orderId && this.earlyConfirms.has(t.orderId)) {
      t.confirmedAt = this.earlyConfirms.get(t.orderId)!;
      this.earlyConfirms.delete(t.orderId);
    }
    this.trades.push(t);
    if (this.trades.length > 100) this.trades.shift();
    const parts = `${t.action} ${t.side} senal ${t.signalPrice} -> ${t.status}${t.avgPrice !== null ? ` a ${t.avgPrice}` : ""}${t.latencyMs !== null ? ` en ${t.latencyMs} ms` : ""}${t.detail ? ` (${t.detail})` : ""}`;
    console.log(`[live] ${parts}`);
    this.emit("trade", t);
    this.emit("state", this.state());
  }

  // ───────────── ejecucion maker (docs/features/live-trading.md) ─────────────

  /** Importe y tokens que reservan las ordenes vivas (no se pueden gastar / vender dos veces) */
  private reserved(): { usd: number; shares: Record<PmSide, number> } {
    const shares = { up: 0, down: 0 };
    let usd = 0;
    for (const o of this.book?.live() ?? []) {
      const rem = this.book!.remaining(o);
      if (o.action === "buy") usd += rem * o.price;
      else shares[o.side] += rem;
    }
    return { usd, shares };
  }

  private tradeFor(key: string): LiveTrade | undefined {
    return this.trades.find((x) => x.signalId === key);
  }

  private touch(t: LiveTrade) {
    this.emit("trade", { ...t });
    this.emit("state", this.state());
  }

  /** Ejecucion (incremento) de una orden maker: posicion, gasto y la operacion que ve la web. */
  private onBookFill(o: RealOrder, shares: number, at: number) {
    const pos = this.position[o.side];
    if (o.action === "buy") {
      pos.shares = round(pos.shares + shares, 6);
      pos.costUsd = round(pos.costUsd + shares * o.price, 6);
      this.spentUsd += shares * o.price;
    } else {
      const frac = pos.shares > 0 ? Math.min(1, shares / pos.shares) : 1;
      pos.costUsd = round(pos.costUsd * (1 - frac), 6);
      pos.shares = round(Math.max(0, pos.shares - shares), 6);
    }
    const t = this.tradeFor(o.key);
    if (!t) return;
    t.filledShares = round(t.filledShares + shares, 6);
    t.filledUsd = round(t.filledUsd + shares * o.price, 6);
    t.avgPrice = round(t.filledUsd / t.filledShares, 6);
    t.slippage = round(o.action === "buy" ? t.avgPrice - t.signalPrice : t.signalPrice - t.avgPrice, 6);
    // llegada del evento (reloj de Binance): una orden maker no trae la hora de Polymarket de su ejecucion
    t.matchedAt ??= at;
    t.status = "matched";
    console.log(`[live] maker ${o.action} ${o.side} ${shares} a ${o.price} (ejecutado ${t.filledShares}/${o.size})`);
    this.touch(t);
  }

  /** La orden maker termino: llena, cancelada sin ejecutarse, rechazada o con error. */
  private onBookDone(o: RealOrder) {
    const t = this.tradeFor(o.key);
    if (!t) return;
    t.orderId = o.id;
    if (o.result === "rejected") {
      t.status = "rejected";
      t.detail = o.error;
    } else if (o.result === "error") {
      t.status = "error";
      t.detail = o.error;
    } else {
      if (t.filledShares <= 0) t.status = "unmatched";
      t.detail = o.cancelReason ? `${o.result === "filled" ? "llena" : "cancelada"}: ${o.cancelReason}` : o.result === "filled" ? "llena" : t.detail;
    }
    console.log(`[live] maker ${o.action} ${o.side} ${o.size} a ${o.price} -> ${t.status}${t.detail ? ` (${t.detail})` : ""}`);
    this.touch(t);
    if (o.error && (o.result === "rejected" || o.result === "error")) console.error(`[live] maker rechazada: ${o.error}`);
  }

  /** Coloca una orden maker y la anota como operacion (en reposo hasta que se ejecute o se cancele). */
  private async placeMaker(base: LiveTrade, token: string, size: number): Promise<RealOrder> {
    base.orderType = "maker";
    base.status = "resting";
    base.requestedUsd = base.action === "buy" ? round(size * base.limitPrice, 2) : null;
    base.requestedShares = base.action === "sell" ? size : null;
    this.record(base);
    const o = await this.book!.place(base.signalId, token, base.side, base.action, base.limitPrice, size);
    base.sentAt = o.sentAt;
    base.respondedAt = o.respondedAt;
    base.latencyMs = o.postMs === null ? null : round(o.postMs, 1);
    base.signMs = o.signMs;
    base.orderId = o.id;
    this.touch(base);
    return o;
  }

  /**
   * Senal de A o C en modo maker: compra = post-only a mejor bid + 1 tick, cancelada a los `makerTtlMs`; venta = post-only a mejor ask
   * - 1 tick (primero se retira la compra en reposo de ese lado) y, si no se lleno en `makerTtlMs`, el resto sale como taker.
   */
  private async executeMaker(s: PmSignal, market: PmMarket, engine: LiveEngine, base: LiveTrade, token: string): Promise<void> {
    if (!this.book) return;
    if (!this.userConnected()) return this.record({ ...base, detail: "canal de usuario desconectado: sin el no se ven las ejecuciones" });
    const ttl = this.c.makerTtlMs ?? 3000;
    const q = this.quote(token);
    const price = makerPrice(s.action, q.bid, q.ask, this.c.tick);
    if (price === null) return this.record({ ...base, detail: "sin libro util para una orden maker" });
    base.limitPrice = price;
    if (s.action === "buy") {
      const usd = realBuyUsd(this.sizing === "min" ? 0 : s.amount, price, this.c, this.c.maxMarketUsd - this.spentUsd - this.reserved().usd);
      if (usd === null) return this.record({ ...base, detail: `fuera de limites (gastado ${round(this.spentUsd, 2)} de ${this.c.maxMarketUsd} USDC en el market)` });
      const o = await this.placeMaker(base, token, Math.ceil(round((usd / price) * 100, 6)) / 100);
      // no se espera: la cola sigue; la cancelacion a los `ttl` ms la hace un temporizador
      if (o.state !== "done") setTimeout(() => void this.book?.cancel(s.id, "ttl"), ttl).unref();
      return;
    }
    // venta: primero fuera la compra en reposo de ese lado
    for (const o of this.book.live()) {
      if (o.side !== s.side || o.action !== "buy") continue;
      await this.book.cancel(o.key, "senal de venta");
      await this.book.waitDone(o.key, 2000);
    }
    const held = Math.floor((this.position[s.side].shares - this.reserved().shares[s.side]) * 100) / 100;
    if (held <= 0) return this.record({ ...base, detail: "sin tokens reales de ese lado que vender" });
    if (held >= this.c.minShares) {
      const o = await this.placeMaker(base, token, held);
      if (o.state !== "done") {
        setTimeout(() => void this.book?.cancel(s.id, "ttl"), ttl).unref();
        await this.book.waitDone(s.id, ttl + 4000);
      }
    }
    // lo que no se vendio como maker sale ya como taker (la senal de venta dice que mantener vale menos)
    if (Math.floor(this.position[s.side].shares * 100) / 100 > 0) await this.execute({ ...s, id: `${s.id}:taker` }, market, engine, base.decidedAt, true);
  }

  private async execute(s: PmSignal, market: PmMarket, engine: LiveEngine, decidedAt: number | null = null, forceTaker = false): Promise<void> {
    if (!this.builder || !this.h2 || this.armedSlug !== s.slug) return;
    const startedAt = this.now();
    const token = s.side === "up" ? market.upToken : market.downToken;
    const limitPrice = limitPriceFor(s.action, s.price, this.c.slippage, this.c.tick);
    const base: LiveTrade = {
      signalId: s.id,
      engine,
      slug: s.slug,
      action: s.action,
      side: s.side,
      reason: s.reason,
      signalTime: s.time,
      signalPrice: s.price,
      decidedAt,
      startedAt,
      paperAmount: s.amount,
      requestedUsd: null,
      requestedShares: null,
      limitPrice,
      sentAt: null,
      respondedAt: null,
      latencyMs: null,
      matchedAt: null,
      confirmedAt: null,
      signMs: null,
      status: "skipped",
      filledShares: 0,
      filledUsd: 0,
      avgPrice: null,
      slippage: null,
      orderId: null,
      detail: null,
    };
    if (!token) return this.record({ ...base, detail: "sin token del market" });
    const maxAge = this.c.maxSignalAgeMs ?? 0;
    if (s.action === "buy" && maxAge > 0 && startedAt - s.time > maxAge)
      return this.record({ ...base, detail: `senal tardia: ${Math.round(startedAt - s.time)} ms > ${maxAge} ms (PM_LIVE_MAX_SIGNAL_AGE_MS)` });
    if (this.execution === "maker" && !forceTaker) return this.executeMaker(s, market, engine, base, token);

    let amount: number;
    if (s.action === "buy") {
      // minimo: paper 0 -> realBuyUsd lo sube al minimo de Polymarket
      const usd = realBuyUsd(this.sizing === "min" ? 0 : s.amount, s.price, this.c, this.c.maxMarketUsd - this.spentUsd - this.reserved().usd);
      if (usd === null) return this.record({ ...base, detail: `fuera de limites (gastado ${round(this.spentUsd, 2)} de ${this.c.maxMarketUsd} USDC en el market)` });
      base.requestedUsd = usd;
      amount = usd;
    } else {
      const held = Math.floor(this.position[s.side].shares * 100) / 100;
      if (held <= 0) return this.record({ ...base, detail: "sin tokens reales de ese lado que vender" });
      base.requestedShares = held;
      amount = held;
    }

    try {
      const t0 = performance.now();
      const signed = await this.builder.buildMarketOrder(
        { tokenID: token, price: limitPrice, amount, side: s.action === "buy" ? Side.BUY : Side.SELL, orderType: OrderType.FAK },
        { tickSize: String(this.c.tick) as never, negRisk: false },
        2,
      );
      const body = JSON.stringify(orderToJsonV2(signed as never, this.c.creds.apiKey, OrderType.FAK));
      const headers = { ...l2Headers(this.c.creds, "POST", "/order", body), "content-type": "application/json" };
      base.signMs = round(performance.now() - t0, 2);
      base.sentAt = this.now();
      const r = await this.h2.request("POST", "/order", headers, body);
      base.respondedAt = this.now();
      base.latencyMs = round(r.ms, 1);
      let parsed: OrderResponse | null = null;
      try {
        parsed = JSON.parse(r.text) as OrderResponse;
      } catch {
        parsed = null;
      }
      const fill = evaluateFill(s.action, s.price, r.status, parsed);
      if (fill.detail === null && !parsed) fill.detail = responseDetail(r.text) ?? null;
      const trade: LiveTrade = { ...base, ...fill };
      if (trade.filledShares > 0) {
        const pos = this.position[s.side];
        if (s.action === "buy") {
          pos.shares = round(pos.shares + trade.filledShares, 6);
          pos.costUsd = round(pos.costUsd + trade.filledUsd, 6);
          this.spentUsd += trade.filledUsd;
        } else {
          const frac = pos.shares > 0 ? Math.min(1, trade.filledShares / pos.shares) : 1;
          pos.costUsd = round(pos.costUsd * (1 - frac), 6);
          pos.shares = round(Math.max(0, pos.shares - trade.filledShares), 6);
        }
      }
      this.record(trade);
    } catch (e) {
      this.record({ ...base, status: "error", respondedAt: base.sentAt ? this.now() : null, detail: e instanceof Error ? e.message : String(e) });
    }
  }
}
