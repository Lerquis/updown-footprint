import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { PressureSample } from "@updown/protocol";
import { applyDelta, exportDelta, watermarks } from "../backup/backup.js";
import { MarketStore } from "./store.js";

const sample = (time: number, v: number, cascade: -1 | 0 | 1 = 0): PressureSample => ({
  time,
  mid: 59_000.5,
  ofi: v,
  ofiZ: -1.25,
  trades: 17,
  buyVol: 1.2345,
  sellVol: 0.5,
  tradesZ: 3.5,
  volZ: 2.25,
  liqBuy: 120_000,
  liqSell: 0,
  cascade,
});

test("presion: se guarda y se lee igual, en orden, por rango y con el signo de la cascada", () => {
  const store = new MarketStore(":memory:");
  store.addPressure(sample(3000, 0.5, 1));
  store.addPressure(sample(1000, -0.25, -1));
  store.addPressure(sample(2000, 0, 0));
  store.addPressure(sample(2000, 9)); // mismo segundo: se ignora el duplicado
  const all = store.pressureBetween(0, 10_000);
  assert.deepEqual(all.map((s) => s.time), [1000, 2000, 3000]);
  assert.deepEqual(all[2], sample(3000, 0.5, 1));
  assert.deepEqual(all[0], sample(1000, -0.25, -1));
  assert.equal(all[1]!.ofi, 0);
  assert.deepEqual(store.pressureBetween(2000, 3000).map((s) => s.time), [2000]);
  store.close();
});

test("presion: el backup incremental la lleva y un estado viejo (sin `pressure`) no la deja fuera", () => {
  const dir = mkdtempSync(join(tmpdir(), "pressure-"));
  try {
    const src = join(dir, "src.db");
    const store = new MarketStore(src);
    for (let t = 1000; t <= 5000; t += 1000) store.addPressure(sample(t, t / 10_000));
    store.flush();
    const db = new DatabaseSync(src);
    assert.equal(watermarks(db).pressure, 5000);
    const oldState = { trades: 0, depth: 0, obi: 0, markets: 0 } as unknown as Parameters<typeof exportDelta>[2];
    const out = join(dir, "delta.db");
    const r = exportDelta(db, out, oldState);
    assert.equal(r.hw.pressure, 5000);
    assert.ok(r.rows >= 5);
    const dst = join(dir, "dst.db");
    new MarketStore(dst).close();
    assert.ok(applyDelta(dst, out) >= 5);
    const back = new MarketStore(dst);
    assert.deepEqual(back.pressureBetween(0, 10_000).map((s) => s.time), [1000, 2000, 3000, 4000, 5000]);
    back.close();
    db.close();
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows: manejador aun abierto si fallo una comprobacion */
    }
  }
});

test("approxTrades: cuenta por los extremos de los ids (0 si no hay trades) sin recorrer la tabla", () => {
  const store = new MarketStore(":memory:");
  assert.equal(store.approxTrades(), 0);
  for (const id of [100, 101, 102, 103, 104]) store.addTrade({ id, symbol: "BTCUSDT", price: 60000, quantity: 0.1, time: 1000 + id, isBuyerMaker: false });
  assert.equal(store.approxTrades(), 5);
  assert.equal(store.approxTrades(), store.counts().trades); // con ids correlativos coincide con el conteo exacto
  store.close();
});
