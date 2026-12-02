import { test } from "node:test";
import assert from "node:assert/strict";
import { RealBook, tradeParts, type CancelResult, type PostResult, type RealOrder, type RealOrderPort } from "./realBook.js";

/** Puerto falso: guarda lo enviado y responde lo que le digan */
class FakePort implements RealOrderPort {
  posts: { token: string; side: string; price: number; size: number }[] = [];
  cancels: string[] = [];
  next = 0;
  /** respuestas de cancelacion por intento (la ultima se repite) */
  cancelReplies: string[] = ["ok"];
  postDelay = 0;
  postReply: (n: number) => string = (n) => JSON.stringify({ success: true, orderID: `oid${n}`, status: "live" });

  async post(token: string, side: "buy" | "sell", price: number, size: number): Promise<PostResult> {
    const n = ++this.next;
    this.posts.push({ token, side, price, size });
    if (this.postDelay) await new Promise((r) => setTimeout(r, this.postDelay));
    return { status: 200, text: this.postReply(n), ms: 5, sentAt: 1, signMs: 1 };
  }

  async cancel(orderId: string): Promise<CancelResult> {
    const i = Math.min(this.cancels.length, this.cancelReplies.length - 1);
    this.cancels.push(orderId);
    const r = this.cancelReplies[i]!;
    const text = r === "ok" ? JSON.stringify({ canceled: [orderId], not_canceled: {} }) : JSON.stringify({ canceled: [], not_canceled: { [orderId]: r } });
    return { status: 200, text, ms: 5, sentAt: 1 };
  }
}

const mk = (port = new FakePort(), maxLive = 4) => ({ port, book: new RealBook(port, () => 1000, maxLive) });
const tradeEv = (id: string, orderId: string, shares: number, status = "MATCHED") => ({ event_type: "trade", id, status, maker_orders: [{ order_id: orderId, matched_amount: String(shares) }] });

test("tradeParts: ordenes nuestras que participan como maker en un trade", () => {
  assert.deepEqual(tradeParts(tradeEv("t1", "o1", 5)), { tradeId: "t1", parts: [{ orderId: "o1", shares: 5 }] });
  assert.equal(tradeParts({ event_type: "order" }), null);
  assert.equal(tradeParts({ event_type: "trade", maker_orders: [] }), null);
});

test("RealBook: coloca, queda viva, se ejecuta (con dedupe del mismo trade) y termina llena sin cancelar", async () => {
  const { port, book } = mk();
  const fills: [number, number][] = [];
  const done: RealOrder[] = [];
  book.on("fill", (_o, shares, at) => fills.push([shares, at]));
  book.on("done", (o) => done.push(o));
  const o = await book.place("k1", "tok", "up", "buy", 0.51, 10);
  assert.equal(o.state, "live");
  assert.equal(o.id, "oid1");
  assert.deepEqual(port.posts, [{ token: "tok", side: "buy", price: 0.51, size: 10 }]);
  book.onUser(tradeEv("t1", "oid1", 4));
  book.onUser(tradeEv("t1", "oid1", 4, "CONFIRMED")); // el mismo trade al confirmarse: no cuenta dos veces
  assert.equal(o.filled, 4);
  book.onUser(tradeEv("t2", "oid1", 6));
  assert.equal(o.filled, 10);
  assert.deepEqual(fills.map((f) => f[0]), [4, 6]);
  assert.equal(o.state, "done");
  assert.equal(o.result, "filled");
  assert.equal(done.length, 1);
  assert.equal(book.live().length, 0);
  await book.cancel("k1", "tarde"); // ya terminada: no hace nada
  assert.deepEqual(port.cancels, []);
});

test("RealBook: una ejecucion que llega antes que la respuesta HTTP no se pierde", async () => {
  const port = new FakePort();
  port.postDelay = 30;
  const { book } = mk(port);
  const p = book.place("k1", "tok", "up", "buy", 0.5, 10);
  // el canal de usuario avisa del trade antes de que POST /order responda
  book.onUser(tradeEv("t1", "oid1", 3));
  const o = await p;
  assert.equal(o.filled, 3);
  assert.equal(o.state, "live");
});

test("RealBook: cancela con exito y deja la orden terminada como no ejecutada", async () => {
  const { port, book } = mk();
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 10);
  await book.cancel("k1", "adverse");
  assert.deepEqual(port.cancels, ["oid1"]);
  assert.equal(o.state, "done");
  assert.equal(o.result, "unfilled");
  assert.equal(o.cancelReason, "adverse");
});

test("RealBook: una cancelacion que falla se reintenta una vez", async () => {
  const port = new FakePort();
  port.cancelReplies = ["error temporal", "ok"];
  const { book } = mk(port);
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 10);
  await book.cancel("k1", "x");
  assert.equal(port.cancels.length, 2);
  assert.equal(o.state, "done");
});

test("RealBook: si no se puede cancelar tras el reintento, alarma y la orden sigue viva (se vuelve a intentar despues)", async () => {
  const port = new FakePort();
  port.cancelReplies = ["error temporal"];
  const { book } = mk(port);
  const alarms: string[] = [];
  book.on("alarm", (m) => alarms.push(m));
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 10);
  await book.cancel("k1", "x");
  assert.equal(alarms.length, 1);
  assert.match(alarms[0]!, /oid1/);
  assert.equal(o.state, "live");
  assert.equal(book.live().length, 1);
});

test("RealBook: 'no cancelada porque ya se ejecuto' cierra la orden sin alarma", async () => {
  const port = new FakePort();
  port.cancelReplies = ["order already matched"];
  const { book } = mk(port);
  const alarms: string[] = [];
  book.on("alarm", (m) => alarms.push(m));
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 10);
  book.onUser(tradeEv("t1", "oid1", 3));
  await book.cancel("k1", "x");
  assert.equal(alarms.length, 0);
  assert.equal(o.state, "done");
  assert.equal(o.result, "partial");
});

test("RealBook: cancelar una orden que aun se esta enviando la cancela en cuanto se conoce su id", async () => {
  const port = new FakePort();
  port.postDelay = 30;
  const { book } = mk(port);
  const p = book.place("k1", "tok", "up", "buy", 0.5, 10);
  await book.cancel("k1", "adverse"); // todavia 'posting'
  const o = await p;
  await book.waitDone("k1", 500);
  assert.deepEqual(port.cancels, ["oid1"]);
  assert.equal(o.state, "done");
});

test("RealBook: tope de ordenes vivas: la siguiente se rechaza sin enviarse", async () => {
  const { port, book } = mk(new FakePort(), 2);
  await book.place("a", "tok", "up", "buy", 0.5, 5);
  await book.place("b", "tok", "down", "buy", 0.4, 5);
  const c = await book.place("c", "tok", "up", "sell", 0.7, 5);
  assert.equal(c.state, "done");
  assert.equal(c.result, "rejected");
  assert.match(c.error!, /tope de 2/);
  assert.equal(port.posts.length, 2);
  // al terminar una, cabe otra
  await book.cancel("a", "x");
  assert.equal((await book.place("d", "tok", "up", "buy", 0.5, 5)).state, "live");
});

test("RealBook: una orden rechazada por Polymarket (p. ej. post-only cruzaria) termina rechazada con su mensaje", async () => {
  const port = new FakePort();
  port.postReply = () => JSON.stringify({ success: false, errorMsg: "order crosses book" });
  const { book } = mk(port);
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 5);
  assert.equal(o.state, "done");
  assert.equal(o.result, "rejected");
  assert.match(o.error!, /crosses/);
});

test("RealBook: cancelAll retira todo lo vivo", async () => {
  const { port, book } = mk();
  await book.place("a", "tok", "up", "buy", 0.5, 5);
  await book.place("b", "tok", "down", "sell", 0.6, 5);
  await book.cancelAll("apagado");
  assert.equal(book.live().length, 0);
  assert.deepEqual(port.cancels.sort(), ["oid1", "oid2"]);
});

test("RealBook: la cancelacion del propio Polymarket (CANCELLATION) tambien cierra la orden", async () => {
  const { book } = mk();
  const o = await book.place("k1", "tok", "up", "buy", 0.5, 5);
  book.onUser({ event_type: "order", id: "oid1", type: "CANCELLATION", timestamp: "1782753357257" });
  assert.equal(o.state, "done");
});

test("RealBook: waitDone resuelve al terminar o devuelve false al agotar el tiempo", async () => {
  const { book } = mk();
  await book.place("k1", "tok", "up", "buy", 0.5, 5);
  assert.equal(await book.waitDone("k1", 20), false);
  setTimeout(() => book.onUser(tradeEv("t1", "oid1", 5)), 10);
  assert.equal(await book.waitDone("k1", 500), true);
});
