import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { PmMarket } from "@updown/protocol";
import { LiveTrader, type LiveTraderConfig } from "./liveTrader.js";

/**
 * Ejecucion maker de LiveTrader (docs/features/live-trading.md): el modo maker de A y C.
 * Nada va a la red: `FakeTrader` sobrescribe el envio y la cancelacion.
 */
const key = generatePrivateKey();
const addr = privateKeyToAccount(key).address;
const cfg = (over: Partial<LiveTraderConfig> = {}): LiveTraderConfig => ({
  clobUrl: "https://clob.example",
  creds: { apiKey: "k", secret: "c2VjcmV0", passphrase: "p", address: addr, funder: "0xfund" },
  privateKey: key,
  password: "testing",
  scale: 0.2,
  minUsd: 1,
  maxUsd: 10,
  minShares: 5,
  maxMarketUsd: 40,
  slippage: 0.02,
  tick: 0.01,
  timeoutMs: 1000,
  ...over,
});
const market = (slug: string): PmMarket => ({ slug, title: slug, start: 0, end: 300_000, upToken: "u", downToken: "d", priceToBeat: null, closePrice: null, changePct: null, status: "live", result: null });

class FakeTrader extends LiveTrader {
  posts: { token: string; side: string; price: number; size: number }[] = [];
  cancels: string[] = [];
  n = 0;
  protected override userConnected(): boolean {
    return true;
  }
  override async postLimitOrder(token: string, side: "buy" | "sell", price: number, size: number) {
    this.posts.push({ token, side, price, size });
    return { status: 200, text: JSON.stringify({ success: true, orderID: `oid${++this.n}`, status: "live" }), ms: 5, sentAt: 1, respondedAt: 2, signMs: 1 };
  }
  override async cancelOrder(orderId: string) {
    this.cancels.push(orderId);
    return { status: 200, text: JSON.stringify({ canceled: [orderId], not_canceled: {} }), ms: 5, sentAt: 1, respondedAt: 2 };
  }
  /** el canal de usuario avisa de una ejecucion como maker */
  fill(orderId: string, shares: number) {
    (this as unknown as { book: { onUser(e: unknown): void } }).book.onUser({ event_type: "trade", id: `t${Math.random()}`, status: "MATCHED", maker_orders: [{ order_id: orderId, matched_amount: String(shares) }] });
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const buySignal = { id: "s1", slug: "m1", time: 1, action: "buy" as const, side: "up" as const, reason: "entry" as const, price: 0.54, fee: 0, shares: 10, amount: 5, pSide: 0.6, edge: 0.05, tau: 200 };

test("LiveTrader + A/C en modo maker: la compra va post-only a mejor bid + 1 tick y se cancela a los TTL ms si no se lleno", async () => {
  const t = new FakeTrader(cfg({ makerTtlMs: 40 }), () => 5000, () => ({ bid: 0.5, ask: 0.54 }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", sizing: "min", execution: "maker" });
  assert.equal(t.state().execution, "maker");
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(20);
  assert.deepEqual(t.posts, [{ token: "u", side: "buy", price: 0.51, size: 5 }]);
  assert.equal(t.trades[0]!.status, "resting");
  assert.equal(t.trades[0]!.signalPrice, 0.54);
  await sleep(80);
  assert.deepEqual(t.cancels, ["oid1"]);
  assert.equal(t.trades[0]!.status, "unmatched");
});

test("LiveTrader + A/C en modo maker: si se llena, pagar menos que el ask de la senal sale como deslizamiento negativo", async () => {
  const t = new FakeTrader(cfg({ makerTtlMs: 500 }), () => 5000, () => ({ bid: 0.5, ask: 0.54 }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", sizing: "min", execution: "maker" });
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(20);
  t.fill("oid1", 5);
  assert.equal(t.trades[0]!.status, "matched");
  assert.equal(t.trades[0]!.avgPrice, 0.51);
  assert.equal(t.trades[0]!.slippage, -0.03);
});

test("LiveTrader + A/C en modo maker: sin libro util no envia nada", async () => {
  const t = new FakeTrader(cfg(), () => 5000, () => ({ bid: null, ask: null }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", execution: "maker" });
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(30);
  assert.equal(t.posts.length, 0);
  assert.match(t.trades[0]!.detail!, /sin libro/);
});

test("LiveTrader + A/C en modo maker: la venta sale como maker (mejor ask - 1 tick) con la compra retirada y, llena, no hay salida taker", async () => {
  const t = new FakeTrader(cfg({ makerTtlMs: 500 }), () => 5000, () => ({ bid: 0.5, ask: 0.6 }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", sizing: "min", execution: "maker" });
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(20);
  t.fill("oid1", 5);
  assert.equal(t.state().position.up.shares, 5);
  const sell = { ...buySignal, id: "s2", action: "sell" as const, reason: "exit" as const, price: 0.5 };
  t.onSignals("c", [sell], market("m1"));
  await sleep(20);
  // maker: mejor ask 0.60 - 1 tick = 0.59, con los 5 tokens reales
  assert.deepEqual(t.posts[1], { token: "u", side: "sell", price: 0.59, size: 5 });
  t.fill("oid2", 5);
  await sleep(20);
  assert.equal(t.state().position.up.shares, 0);
  assert.equal(t.trades.length, 2); // sin operacion taker de respaldo
  assert.equal(t.trades[1]!.status, "matched");
  assert.equal(t.trades[1]!.orderType, "maker");
});

test("LiveTrader + A/C en modo maker: sin canal de usuario no coloca ordenes (no veria las ejecuciones)", async () => {
  class Disconnected extends FakeTrader {
    protected override userConnected(): boolean {
      return false;
    }
  }
  const t = new Disconnected(cfg(), () => 5000, () => ({ bid: 0.5, ask: 0.54 }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", sizing: "min", execution: "maker" });
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(30);
  assert.equal(t.posts.length, 0);
  assert.match(t.trades[0]!.detail!, /canal de usuario/);
});

test("LiveTrader + A/C en modo maker: el cambio de market retira las ordenes en reposo del anterior", async () => {
  const t = new FakeTrader(cfg({ makerTtlMs: 5000 }), () => 5000, () => ({ bid: 0.5, ask: 0.54 }));
  t.onMarket(market("m1"));
  t.setArmed("m1", true, { engine: "c", sizing: "min", execution: "maker" });
  t.onSignals("c", [buySignal], market("m1"));
  await sleep(30);
  t.onMarket(market("m2"));
  await sleep(30);
  assert.deepEqual(t.cancels, ["oid1"]);
  assert.equal(t.state().armedSlug, null);
});
