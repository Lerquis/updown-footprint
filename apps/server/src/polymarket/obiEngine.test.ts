import { test } from "node:test";
import assert from "node:assert/strict";
import { OBI_METRICS, type AggTrade, type ObiSample, type PmMarket } from "@updown/protocol";
import { obiScore, type ObiScoreConfig } from "../analysis/obi.js";
import { PmFeed, TimedEngine } from "./timedEngine.js";
import { DEFAULT_STRATEGY } from "./strategy.js";

/** Motor O (OBI) y su control R (docs/features/obi-engine.md): solo cambia el flujo que mueve la probabilidad. */
const T0 = 1_700_000_100_000;
const market: PmMarket = { slug: "m", title: "t", start: T0, end: T0 + 300_000, upToken: "u", downToken: "d", priceToBeat: 60_000, closePrice: null, changePct: null, status: "live", result: null };
const cfg: ObiScoreConfig = { metric: OBI_METRICS.indexOf("top5"), windowS: 5, full: 0.5 };
const sample = (time: number, top5: number): ObiSample => {
  const v = OBI_METRICS.map((m) => (m === "top5" ? top5 : 0));
  return { time, mid: 60_000, last: v, mean: v, min: v, max: v };
};

test("obiScore: media de los segundos completos anteriores a T, entre `full`, cortada en +-1", () => {
  const T = T0 + 10_000;
  // segundos [T-5s .. T-1s]: 0.1, 0.2, 0.3, 0.4, 0.5 -> media 0.3 -> 0.3 / 0.5 = 0.6
  const s = [0.1, 0.2, 0.3, 0.4, 0.5].map((v, i) => sample(T - 5000 + i * 1000, v));
  assert.ok(Math.abs(obiScore(s, T, cfg) - 0.6) < 1e-9);
  // la mitad de `full` vale 0,5; el doble o mas se corta en 1; el signo se conserva
  assert.ok(Math.abs(obiScore([sample(T - 1000, 0.25)], T, cfg) - 0.5) < 1e-9);
  assert.equal(obiScore([sample(T - 1000, 0.9)], T, cfg), 1);
  assert.equal(obiScore([sample(T - 1000, -0.9)], T, cfg), -1);
});

test("obiScore: ignora el segundo en curso y lo anterior a la ventana; sin muestras vale 0", () => {
  const T = T0 + 10_000;
  assert.equal(obiScore([], T, cfg), 0);
  // la muestra de [T, T+1s) aun no existe en el instante T; la de T-6s ya sale de la ventana de 5 s
  assert.equal(obiScore([sample(T - 6000, 0.4), sample(T, 0.4)], T, cfg), 0);
  assert.ok(Math.abs(obiScore([sample(T - 6000, -0.4), sample(T - 1000, 0.2)], T, cfg) - 0.4) < 1e-9);
});

test("obiScore: usa la metrica elegida", () => {
  const T = T0 + 10_000;
  const v = OBI_METRICS.map((m) => (m === "l1" ? 0.5 : m === "b10" ? -0.5 : 0));
  const s: ObiSample = { time: T - 1000, mid: 60_000, last: v, mean: v, min: v, max: v };
  assert.equal(obiScore([s], T, { ...cfg, metric: OBI_METRICS.indexOf("l1") }), 1);
  assert.equal(obiScore([s], T, { ...cfg, metric: OBI_METRICS.indexOf("b10") }), -1);
  assert.equal(obiScore([s], T, { ...cfg, metric: OBI_METRICS.indexOf("top5") }), 0);
});

const trade = (id: number, time: number): AggTrade => ({ id, price: 60_000 + Math.round(Math.sin(id / 9) * 30), quantity: 0.1 + (id % 5) * 0.03, time, isBuyerMaker: id % 3 === 0, symbol: "BTCUSDT" });

test("motor O vs control R: mismos datos, la unica diferencia es el flujo (OBI > 0 sube la P de O; con OBI 0 son iguales)", () => {
  const strategy = { ...DEFAULT_STRATEGY, warmupS: 0 };
  const base = { mode: "asOf" as const, delayMs: 150, strategy, retentionMs: 900_000, decisionsMax: 50 };
  const feed = new PmFeed();
  let obi = 0.4;
  const o = new TimedEngine({ ...base, id: "o", flow: () => obi / 0.5 }, feed);
  const r = new TimedEngine({ ...base, id: "r", flow: () => 0 }, feed);
  let id = 0;
  for (let t = T0 - 300_000; t < T0 + 120_000; t += 450) {
    const tr = trade(id++, t);
    o.addTrade(tr);
    r.addTrade(tr);
  }
  let seen = 0;
  for (let T = T0 + 30_000; T < T0 + 90_000; T += 1000) {
    feed.onChainlink(T - 400, 60_010); // 10 USD por encima del price to beat
    feed.onQuote("u", 0.5, 0.52, T - 300);
    feed.onQuote("d", 0.47, 0.49, T - 300);
    obi = T < T0 + 60_000 ? 0.4 : 0;
    const po = o.step(T, market, [])!.point;
    const pr = r.step(T, market, [])!.point;
    assert.equal(pr.flow, 0);
    if (T < T0 + 60_000) {
      assert.ok(po.flow! > 0.79 && po.flow! <= 0.8 + 1e-9);
      assert.ok(po.pModel! > pr.pModel!, `O ${po.pModel} debe superar a R ${pr.pModel}`);
      seen++;
    } else {
      assert.equal(po.flow, 0);
      assert.equal(po.pModel, pr.pModel);
    }
  }
  assert.ok(seen > 0);
});

test("motor O: con OBI negativo baja la P(Up) frente al control", () => {
  const strategy = { ...DEFAULT_STRATEGY, warmupS: 0 };
  const base = { mode: "asOf" as const, delayMs: 150, strategy, retentionMs: 900_000, decisionsMax: 50 };
  const feed = new PmFeed();
  const o = new TimedEngine({ ...base, id: "o", flow: () => -0.8 }, feed);
  const r = new TimedEngine({ ...base, id: "r", flow: () => 0 }, feed);
  let id = 0;
  for (let t = T0 - 300_000; t < T0 + 120_000; t += 450) {
    const tr = trade(id++, t);
    o.addTrade(tr);
    r.addTrade(tr);
  }
  const T = T0 + 60_000;
  feed.onChainlink(T - 400, 60_010);
  feed.onQuote("u", 0.5, 0.52, T - 300);
  feed.onQuote("d", 0.47, 0.49, T - 300);
  assert.ok(o.step(T, market, [])!.point.pModel! < r.step(T, market, [])!.point.pModel!);
});
