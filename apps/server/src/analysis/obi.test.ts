import { test } from "node:test";
import assert from "node:assert/strict";
import { OBI_METRICS, type ObiSample } from "@updown/protocol";
import { computeObi, ObiAggregator } from "./obi.js";

const side = (levels: [number, number][]) => new Map(levels);
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const idx = (m: (typeof OBI_METRICS)[number]) => OBI_METRICS.indexOf(m);

test("libro vacío o cruzado: sin lectura", () => {
  assert.equal(computeObi(side([]), side([[100, 1]])), null);
  assert.equal(computeObi(side([[100, 1]]), side([])), null);
  assert.equal(computeObi(side([[101, 1]]), side([[100, 1]])), null);
});

test("libro simétrico: todas las métricas en 0 y mid correcto", () => {
  const r = computeObi(side([[99.9, 2], [99.8, 3]]), side([[100.1, 2], [100.2, 3]]))!;
  near(r.mid, 100);
  for (const v of r.values) near(v, 0);
});

test("L1 y top5 usan solo los mejores niveles", () => {
  // mejor bid 3, mejor ask 1 => L1 = (3-1)/(3+1) = 0.5
  const bids = side([[99.99, 3], [99.5, 100]]);
  const asks = side([[100.01, 1]]);
  const r = computeObi(bids, asks)!;
  near(r.values[idx("l1")]!, 0.5);
  // top5: bids 103, asks 1
  near(r.values[idx("top5")]!, (103 - 1) / (103 + 1));
});

test("top5 ignora del sexto nivel en adelante, en ambos lados", () => {
  const bids = side([[99.9, 1], [99.8, 1], [99.7, 1], [99.6, 1], [99.5, 1], [99.4, 1000]]);
  const asks = side([[100.1, 1], [100.2, 1], [100.3, 1], [100.4, 1], [100.5, 1], [100.6, 1000]]);
  const r = computeObi(bids, asks)!;
  near(r.values[idx("top5")]!, 0);
  // el orden de llegada no cambia el resultado
  const rev = computeObi(side([...bids].reverse()), side([...asks].reverse()))!;
  near(rev.values[idx("top5")]!, 0);
});

test("bandas: b2 (±2 bps) deja fuera lo lejano; b10 lo incluye", () => {
  // mid 100: 2 bps = 0.02, 10 bps = 0.1
  const bids = side([[99.99, 1], [99.95, 4]]); // d = 0.01 y 0.05
  const asks = side([[100.01, 1], [100.05, 1]]);
  const r = computeObi(bids, asks)!;
  near(r.values[idx("b2")]!, 0); // 1 vs 1
  near(r.values[idx("b10")]!, (5 - 2) / (5 + 2));
});

test("w pesa más lo cercano al mid", () => {
  // misma cantidad total en la banda, pero los bids están pegados al mid y los asks al borde
  // mid 100 (lo fijan el mejor bid y el mejor ask, este con cantidad casi nula)
  const bids = side([[99.99, 1]]); // d=0.01
  const asks = side([[100.01, 1e-12], [100.09, 1]]); // d=0.01 (casi vacío) y 0.09
  const r = computeObi(bids, asks)!;
  near(r.values[idx("b10")]!, 0);
  near(r.values[idx("w")]!, (0.9 - 0.1) / (0.9 + 0.1));
});

test("agregador: una muestra por segundo con last/mean/min/max", () => {
  const out: ObiSample[] = [];
  const agg = new ObiAggregator((s) => out.push(s));
  const rd = (v: number) => ({ mid: 100 + v, values: OBI_METRICS.map(() => v) });
  agg.push(1000, rd(0.2));
  agg.push(1400, rd(-0.4));
  agg.push(1900, rd(0.5));
  assert.equal(out.length, 0); // el segundo en curso aún no se entrega
  agg.push(2100, rd(0.1));
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.time, 1000);
  assert.equal(s.mid, 100.5);
  assert.deepEqual(s.last, OBI_METRICS.map(() => 0.5));
  assert.deepEqual(s.min, OBI_METRICS.map(() => -0.4));
  assert.deepEqual(s.max, OBI_METRICS.map(() => 0.5));
  assert.deepEqual(s.mean, OBI_METRICS.map(() => 0.1));
});

test("agregador: lecturas de un segundo anterior se ignoran y los saltos de segundos no inventan muestras", () => {
  const out: ObiSample[] = [];
  const agg = new ObiAggregator((s) => out.push(s));
  const rd = (v: number) => ({ mid: 100, values: OBI_METRICS.map(() => v) });
  agg.push(5000, rd(0.3));
  agg.push(4000, rd(0.9)); // tardía: ignorada
  agg.push(9000, rd(0.1)); // salto de 4 s: solo se entrega el 5000
  assert.equal(out.length, 1);
  assert.equal(out[0]!.time, 5000);
  assert.deepEqual(out[0]!.last, OBI_METRICS.map(() => 0.3));
});
