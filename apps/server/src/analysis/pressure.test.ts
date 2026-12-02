import assert from "node:assert/strict";
import { test } from "node:test";
import type { PressureSample } from "@updown/protocol";
import { parseForceOrder } from "../binance/liquidationClient.js";
import { DEFAULT_PRESSURE, detectCascade, ofiStep, PressureAggregator, RollingStats, topOfBook, type TopOfBook } from "./pressure.js";

const side = (levels: [number, number][]) => new Map(levels);
const tob = (bidP: number, bidQ: number, askP: number, askQ: number): TopOfBook => ({ bidP, bidQ, askP, askQ });

test("topOfBook: mejor bid y mejor ask con su cantidad; null si falta un lado o esta cruzado", () => {
  const t = topOfBook(side([[99, 5], [100, 2], [98, 9]]), side([[102, 7], [101, 3], [103, 1]]))!;
  assert.deepEqual(t, tob(100, 2, 101, 3));
  assert.equal(topOfBook(side([]), side([[101, 1]])), null);
  assert.equal(topOfBook(side([[100, 1]]), side([])), null);
  assert.equal(topOfBook(side([[102, 1]]), side([[101, 1]])), null);
});

test("ofiStep: sin cambios = 0; mas bid o menos ask = positivo; lo contrario = negativo", () => {
  const base = tob(100, 5, 101, 5);
  assert.equal(ofiStep(base, base), 0);
  // mismo precio: crece el bid en 3 -> +3 · crece el ask en 3 -> -3
  assert.equal(ofiStep(base, tob(100, 8, 101, 5)), 3);
  assert.equal(ofiStep(base, tob(100, 5, 101, 8)), -3);
  // se retira volumen del bid (-2) o del ask (+2)
  assert.equal(ofiStep(base, tob(100, 3, 101, 5)), -2);
  assert.equal(ofiStep(base, tob(100, 5, 101, 3)), 2);
});

test("ofiStep: los asks desaparecen (el ask sube) = presion compradora; los bids desaparecen = vendedora", () => {
  const base = tob(100, 5, 101, 4);
  // el nivel 101 se agota y el mejor ask pasa a 102 (cantidad 6): +askQ anterior (4)
  assert.equal(ofiStep(base, tob(100, 5, 102, 6)), 4);
  // el bid 100 se agota y el mejor bid pasa a 99 (cantidad 7): -bidQ anterior (5)
  assert.equal(ofiStep(base, tob(99, 7, 101, 4)), -5);
  // un bid nuevo mas alto entra con 2: +2 · un ask nuevo mas bajo entra con 3: -3
  assert.equal(ofiStep(base, tob(100.5, 2, 101, 4)), 2);
  assert.equal(ofiStep(base, tob(100, 5, 100.5, 3)), -3);
});

test("RollingStats: media, desviacion, z-score con minimo de datos y RMS; descarta lo viejo", () => {
  const r = new RollingStats(4);
  [1, 2, 3, 4].forEach((x) => r.push(x));
  assert.equal(r.mean(), 2.5);
  assert.ok(Math.abs(r.std() - Math.sqrt(1.25)) < 1e-9);
  assert.ok(Math.abs(r.z(5, 4) - 2.5 / Math.sqrt(1.25)) < 1e-9);
  assert.equal(r.z(5, 5), 0); // pocos datos
  r.push(10); // sale el 1
  assert.equal(r.count, 4);
  assert.equal(r.mean(), 4.75);
  const flat = new RollingStats(5);
  [3, 3, 3].forEach((x) => flat.push(x));
  assert.equal(flat.z(9, 2), 0); // ventana plana: sin z
  const s = new RollingStats(3);
  [3, -4].forEach((x) => s.push(x));
  assert.ok(Math.abs(s.rms() - Math.sqrt(12.5)) < 1e-9);
  assert.ok(Math.abs(s.scaled(-5, 2) - -5 / Math.sqrt(12.5)) < 1e-9);
});

test("detectCascade: necesita eventos, USD y dominancia en una direccion", () => {
  const cfg = { minEvents: 3, minUsd: 100_000, dominance: 2 };
  assert.equal(detectCascade({ buyN: 3, buyUsd: 150_000, sellN: 0, sellUsd: 0 }, cfg), 1);
  assert.equal(detectCascade({ buyN: 0, buyUsd: 0, sellN: 4, sellUsd: 300_000 }, cfg), -1);
  assert.equal(detectCascade({ buyN: 2, buyUsd: 500_000, sellN: 0, sellUsd: 0 }, cfg), 0); // pocos eventos
  assert.equal(detectCascade({ buyN: 5, buyUsd: 50_000, sellN: 0, sellUsd: 0 }, cfg), 0); // poco dinero
  assert.equal(detectCascade({ buyN: 3, buyUsd: 150_000, sellN: 3, sellUsd: 100_000 }, cfg), 0); // sin dominancia
});

test("parseForceOrder: normaliza el payload y descarta lo inutilizable", () => {
  const raw = { e: "forceOrder", E: 1000, o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "0.5", p: "59000", ap: "58900", X: "FILLED", l: "0.5", z: "0.5", T: 999 } };
  const l = parseForceOrder(raw)!;
  assert.equal(l.side, "SELL");
  assert.equal(l.time, 999);
  assert.equal(l.price, 58900); // precio medio de ejecucion
  assert.equal(l.usd, 58900 * 0.5);
  assert.equal(parseForceOrder({ ...raw, o: { ...raw.o, ap: "0" } })!.price, 59000); // sin precio medio: el de la orden
  assert.equal(parseForceOrder({ ...raw, o: { ...raw.o, S: "X" } }), null);
  assert.equal(parseForceOrder({ e: "aggTrade" }), null);
  assert.equal(parseForceOrder(null), null);
});

const cfg = { ...DEFAULT_PRESSURE, windowS: 60, minSamples: 5, graceMs: 500, liqWindowS: 5, minUsd: 100_000 };
const collect = (c = cfg) => {
  const out: PressureSample[] = [];
  return { out, agg: new PressureAggregator((s) => out.push(s), c) };
};

test("agregador: cuenta trades y volumen agresor por segundo y cierra el segundo tras la gracia", () => {
  const { out, agg } = collect();
  agg.addBook(1000, 0, 100);
  agg.addTrade(1100, 2, false); // comprador agresor
  agg.addTrade(1500, 1, true); // vendedor agresor
  agg.addTrade(1900, 0.5, false);
  agg.addBook(1950, 3, 101);
  agg.addBook(2400, 0, 101); // 2400 < 2000 + 500: el segundo 1000 aun no se cierra
  assert.equal(out.length, 0);
  agg.addBook(2600, 0, 101);
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.time, 1000);
  assert.equal(s.trades, 3);
  assert.equal(s.buyVol, 2.5);
  assert.equal(s.sellVol, 1);
  assert.equal(s.ofi, 3);
  assert.equal(s.mid, 101);
  assert.equal(s.liqBuy, 0);
  assert.equal(s.cascade, 0);
});

test("agregador: los segundos sin datos salen vacios (la cinta quieta cuenta) y con el ultimo mid", () => {
  const { out, agg } = collect();
  agg.addBook(1000, 0, 100);
  agg.addTrade(1200, 1, false);
  agg.addBook(5600, 0, 105); // salta 4 s (el segundo 4000 cierra con reloj >= 5500)
  assert.deepEqual(out.map((s) => s.time), [1000, 2000, 3000, 4000]);
  assert.equal(out[0]!.trades, 1);
  assert.equal(out[1]!.trades, 0);
  assert.equal(out[1]!.mid, 100); // hereda el del ultimo cerrado, no el 105 que llega despues
  assert.equal(out[3]!.mid, 100);
  assert.equal(out[2]!.buyVol + out[2]!.sellVol, 0);
});

test("agregador: z-score de la cinta frente a los segundos anteriores; 0 sin historia", () => {
  const { out, agg } = collect();
  // 10 segundos tranquilos (1 y 2 trades alternados), luego un pico de 20 trades
  for (let i = 0; i < 10; i++) {
    const t = 1000 * (i + 1);
    agg.addBook(t, 0, 100);
    for (let k = 0; k < 1 + (i % 2); k++) agg.addTrade(t + 100 + k, 1, false);
  }
  const peak = 11_000;
  agg.addBook(peak, 0, 100);
  for (let k = 0; k < 20; k++) agg.addTrade(peak + 100 + k, 1, k % 2 === 0);
  agg.addBook(13_000, 0, 100);
  const byTime = new Map(out.map((s) => [s.time, s]));
  assert.equal(byTime.get(1000)!.tradesZ, 0); // sin historia
  assert.equal(byTime.get(4000)!.tradesZ, 0); // 3 valores < minSamples
  const p = byTime.get(peak)!;
  assert.equal(p.trades, 20);
  assert.ok(p.tradesZ > 10, `tradesZ ${p.tradesZ}`);
  assert.ok(p.volZ > 10, `volZ ${p.volZ}`);
  assert.ok(Math.abs(byTime.get(7000)!.tradesZ) < 2); // un segundo normal no es anomalo
});

test("agregador: ofiZ escala el OFI por el RMS de los segundos anteriores y conserva el signo", () => {
  const { out, agg } = collect();
  for (let i = 0; i < 8; i++) agg.addBook(1000 * (i + 1) + 100, i % 2 ? 2 : -2, 100); // RMS = 2
  agg.addBook(9100, -10, 100);
  agg.addBook(11_000, 0, 100);
  const s = out.find((x) => x.time === 9000)!;
  assert.equal(s.ofi, -10);
  assert.equal(s.ofiZ, -5);
  assert.equal(out.find((x) => x.time === 2000)!.ofiZ, 0); // sin historia
});

test("agregador: liquidaciones por direccion y cascada con cluster en la ventana", () => {
  const { out, agg } = collect();
  agg.addBook(1000, 0, 100);
  // 3 compras forzadas (shorts liquidados) repartidas en 2 segundos: 60k + 50k + 40k
  agg.addLiquidation(1200, "BUY", 60_000);
  agg.addLiquidation(1800, "BUY", 50_000);
  agg.addLiquidation(2300, "BUY", 40_000);
  agg.addLiquidation(2400, "SELL", 20_000);
  agg.addBook(4000, 0, 100);
  const s1 = out.find((x) => x.time === 1000)!;
  const s2 = out.find((x) => x.time === 2000)!;
  assert.equal(s1.liqBuy, 110_000);
  assert.equal(s1.cascade, 0); // 2 eventos: aun no hay cluster
  assert.equal(s2.liqBuy, 40_000);
  assert.equal(s2.liqSell, 20_000);
  assert.equal(s2.cascade, 1); // 3 eventos y 150k acumulados en la ventana, 7,5x lo de la contraria
  // la cascada se apaga cuando los eventos salen de la ventana (5 s)
  agg.addBook(12_000, 0, 100);
  assert.equal(out.find((x) => x.time === 9000)!.cascade, 0);
});

test("agregador: entradas de un segundo ya cerrado se ignoran y un corte largo no inunda de segundos vacios", () => {
  const { out, agg } = collect();
  agg.addBook(1000, 0, 100);
  agg.addBook(5000, 0, 100);
  const n = out.length;
  agg.addTrade(1500, 99, false); // llega tarde: el segundo 1000 ya salio
  assert.equal(out.length, n);
  assert.equal(out.find((x) => x.time === 1000)!.trades, 0);
  // salto de 10 minutos: no se emiten ~600 segundos vacios
  agg.addBook(5000 + 600_000, 0, 100);
  assert.ok(out.length < n + 100, `emitidas ${out.length}`);
  assert.ok(out.every((s, i) => i === 0 || s.time > out[i - 1]!.time)); // siempre crecientes
});
