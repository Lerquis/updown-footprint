import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OBI_METRICS, type ObiSample } from "@updown/protocol";
import { applyDelta, exportDelta, watermarks } from "../backup/backup.js";
import { MarketStore } from "./store.js";

const n = OBI_METRICS.length;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4; // como el agregador
const sample = (time: number, v: number): ObiSample => ({
  time,
  mid: 59_000.5 + v,
  last: OBI_METRICS.map((_, i) => r4(v + i / 100)),
  mean: OBI_METRICS.map(() => r4(v / 2)),
  min: OBI_METRICS.map(() => -0.9),
  max: OBI_METRICS.map(() => 0.9),
});

test("OBI: se guarda y se lee igual (4 decimales), en orden y por rango", () => {
  const store = new MarketStore(":memory:");
  store.addObi(sample(3000, 0.1234));
  store.addObi(sample(1000, -0.5));
  store.addObi(sample(2000, 0.3));
  store.addObi(sample(2000, 0.9)); // mismo segundo: se ignora el duplicado
  const all = store.obiBetween(0, 10_000);
  assert.deepEqual(all.map((s) => s.time), [1000, 2000, 3000]);
  assert.equal(all[2]!.last.length, n);
  assert.deepEqual(all[2], sample(3000, 0.1234)); // los valores ya vienen a 4 decimales (los redondea el agregador)
  assert.equal(all[1]!.last[0], 0.3);
  assert.deepEqual(store.obiBetween(2000, 3000).map((s) => s.time), [2000]);
  store.close();
});

test("OBI: el backup incremental lleva la tabla nueva y un estado viejo (sin `obi`) no la deja fuera", () => {
  const dir = mkdtempSync(join(tmpdir(), "obi-"));
  try {
    const src = join(dir, "src.db");
    const store = new MarketStore(src);
    for (let t = 1000; t <= 5000; t += 1000) store.addObi(sample(t, t / 10_000));
    store.flush();
    const db = new DatabaseSync(src);
    assert.equal(watermarks(db).obi, 5000);
    // estado guardado por una version anterior: sin la marca `obi`
    const oldState = { trades: 0, depth: 0, markets: 0 } as unknown as Parameters<typeof exportDelta>[2];
    const out = join(dir, "delta.db");
    const r = exportDelta(db, out, oldState);
    assert.equal(r.hw.obi, 5000);
    assert.ok(r.rows >= 5);
    // restaurar: base nueva con el esquema y aplicar el incremental
    const dst = join(dir, "dst.db");
    new MarketStore(dst).close();
    assert.ok(applyDelta(dst, out) >= 5);
    const back = new MarketStore(dst);
    assert.deepEqual(back.obiBetween(0, 10_000).map((s) => s.time), [1000, 2000, 3000, 4000, 5000]);
    back.close();
    db.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("la base quita lo que dejo el motor M (una sola vez) y conserva el resto del market", () => {
  const dir = mkdtempSync(join(tmpdir(), "purge-"));
  try {
    const path = join(dir, "old.db");
    // base "antigua": un market con engines.c y engines.m, params con la config del maker y columnas m_*
    const store = new MarketStore(path);
    store.close();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version = 0");
    // las bases antiguas tienen las columnas m_* (las nuevas ya no se crean)
    for (const [c, t] of [["m_trades", "INTEGER"], ["m_invested", "REAL"], ["m_net", "REAL"]]) db.exec(`ALTER TABLE markets ADD COLUMN ${c} ${t}`);
    const rec = { market: { slug: "x", start: 0, end: 300000, result: "up", status: "closed" }, engines: { c: { points: [], trades: [] }, m: { points: [{ time: 1 }], trades: [], orderLog: [{ id: "o1" }] } }, complete: true };
    const params = { strategy: {}, maker: { edge: 0.05 }, engines: [{ id: "a" }, { id: "m", kind: "maker" }] };
    db.prepare("INSERT INTO markets (slug, start, result, saved_at, data, params, m_trades, m_invested, m_net, c_trades, delta, end_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("x", 0, "up", 1, JSON.stringify(rec), JSON.stringify(params), 3, 12.5, 1.1, 2, 0, 300000);
    db.close();

    const again = new MarketStore(path);
    again.close();
    const chk = new DatabaseSync(path);
    const row = chk.prepare("SELECT data, params, m_trades, m_invested, m_net, c_trades FROM markets WHERE slug = 'x'").get() as { data: string; params: string; m_trades: number | null; m_invested: number | null; m_net: number | null; c_trades: number };
    const data = JSON.parse(row.data) as { engines: Record<string, unknown> };
    assert.deepEqual(Object.keys(data.engines), ["c"]);
    const p = JSON.parse(row.params) as { maker?: unknown; engines: { id: string }[] };
    assert.equal(p.maker, undefined);
    assert.deepEqual(p.engines.map((e) => e.id), ["a"]);
    assert.deepEqual([row.m_trades, row.m_invested, row.m_net], [null, null, null]);
    assert.equal(row.c_trades, 2); // lo demas no se toca
    assert.equal((chk.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    chk.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows: un manejador aun abierto si fallo una comprobacion; el error real es el de la comprobacion */
    }
  }
});
