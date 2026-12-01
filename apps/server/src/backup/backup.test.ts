import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { signV4 } from "./s3.js";
import { applyDelta, backupsToPrune, DELTA_OVERLAP_MS, deltaFolder, exportDelta, exportDeltaInWorker, shouldMoveLatest, snapshot, watermarks } from "./backup.js";
import { parseMemoryStat } from "../memory.js";

test("signV4 reproduce el ejemplo oficial de AWS (GET Object con Range)", () => {
  const h = signV4({
    method: "GET",
    host: "examplebucket.s3.amazonaws.com",
    path: "/test.txt",
    headers: { range: "bytes=0-9" },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    amzDate: "20130524T000000Z",
    region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  });
  assert.equal(
    h.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

test("snapshot copia una base WAL mientras sigue abierta para escribir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  try {
    const src = join(dir, "a.db");
    const db = new DatabaseSync(src);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER)");
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    for (let i = 0; i < 1000; i++) ins.run(i);
    await snapshot(src, join(dir, "b.db"));
    ins.run(1000); // la base original sigue usable
    const copy = new DatabaseSync(join(dir, "b.db"));
    assert.deepEqual({ ...copy.prepare("SELECT count(*) n FROM t").get() }, { n: 1000 });
    copy.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const H = 3600_000;
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const item = (hoursAgo: number, name = `updown/v2/polymarket-${hoursAgo}h.db.gz`) => ({ key: name, lastModified: NOW - hoursAgo * H });

const P = "updown/v2/";
const full = (hoursAgo: number) => ({ key: `${P}polymarket-${hoursAgo}h.db.gz`, lastModified: NOW - hoursAgo * H });
const delta = (ofHoursAgo: number, hoursAgo: number) => ({ key: `${deltaFolder(P, full(ofHoursAgo).key)}delta-${hoursAgo}h.db.gz`, lastModified: NOW - hoursAgo * H });

test("backupsToPrune: conserva los completos de las ultimas keepHours h y sus incrementales", () => {
  const items = [full(1), full(25), full(47), delta(1, 0), delta(25, 24)];
  assert.deepEqual(backupsToPrune(items, NOW, 48, P), []);
});

test("backupsToPrune: borra completos antiguos (sin una por dia para siempre) y sus incrementales", () => {
  const items = [full(100), full(80), full(50), full(26), full(2), delta(100, 99), delta(80, 79), delta(50, 30), delta(26, 3), delta(2, 1)];
  const pruned = backupsToPrune(items, NOW, 48, P).sort();
  assert.deepEqual(pruned, [full(100).key, full(80).key, full(50).key, delta(100, 99).key, delta(80, 79).key, delta(50, 30).key].sort());
});

test("backupsToPrune: siempre quedan los 2 completos mas recientes, el protegido y lo que no es copia", () => {
  const items = [full(300), full(200), full(100), delta(100, 90), { key: `${P}latest.json`, lastModified: NOW - 500 * H }];
  const pruned = backupsToPrune(items, NOW, 48, P, [full(300).key]);
  assert.deepEqual(pruned, []);
  // incrementales huerfanos (su completo ya no existe) se borran
  assert.deepEqual(backupsToPrune([full(1), delta(5, 4)], NOW, 48, P), [delta(5, 4).key]);
});

/** base con el esquema real de MarketStore (las 3 tablas que se respaldan) */
function makeDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE markets (slug TEXT PRIMARY KEY, start INTEGER NOT NULL, result TEXT NOT NULL, saved_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE agg_trades (id INTEGER PRIMARY KEY, time INTEGER NOT NULL, price REAL NOT NULL, qty REAL NOT NULL, sell INTEGER NOT NULL);
    CREATE TABLE depth_columns (time INTEGER PRIMARY KEY, mid REAL NOT NULL, lo REAL NOT NULL, step REAL NOT NULL, q BLOB NOT NULL);`);
  return db;
}
const T0 = Date.UTC(2026, 11, 1);
function addHour(db: DatabaseSync, hour: number, opts: { lateTrade?: boolean } = {}) {
  const t = db.prepare("INSERT OR IGNORE INTO agg_trades VALUES (?, ?, ?, ?, ?)");
  for (let i = 0; i < 60; i++) t.run(hour * 1000 + i, T0 + hour * H + i * 60_000, 100 + i, 1, i % 2);
  // trade que llega tarde con hora vieja (relleno REST tras reiniciar): dentro del solape
  if (opts.lateTrade) t.run(hour * 1000 - 500, T0 + hour * H - 10 * 60_000, 99, 1, 0);
  db.prepare("INSERT OR IGNORE INTO depth_columns VALUES (?, ?, ?, ?, ?)").run(T0 + hour * H, 100, 99, 1, Buffer.from([1, 2, 3]));
  db.prepare("INSERT OR REPLACE INTO markets VALUES (?, ?, ?, ?, ?)").run(`m-${hour}`, T0 + hour * H, "up", T0 + hour * H + 1, `{"h":${hour}}`);
}
const dump = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return ["agg_trades", "depth_columns", "markets"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all().map((r) => JSON.stringify(r, (_k, v) => (v instanceof Uint8Array ? [...v] : v))));
  } finally {
    db.close();
  }
};

test("completo + incrementales en orden = la base (con filas tardias dentro del solape)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  try {
    const src = join(dir, "live.db");
    const db = makeDb(src);
    addHour(db, 0);
    addHour(db, 1);
    await snapshot(src, join(dir, "full.db"));
    const snap = new DatabaseSync(join(dir, "full.db"), { readOnly: true });
    let hw = watermarks(snap);
    snap.close();
    const deltas: string[] = [];
    for (let h = 2; h <= 5; h++) {
      addHour(db, h, { lateTrade: h === 4 });
      const out = join(dir, `d${h}.db`);
      // el primero por el worker (camino del servidor), el resto en el hilo principal: mismo SQL
      const r = h === 2 ? await exportDeltaInWorker(src, out, hw) : exportDelta(db, out, hw);
      assert.ok(r.rows > 0);
      hw = r.hw;
      deltas.push(out);
    }
    db.close();
    for (const d of deltas) applyDelta(join(dir, "full.db"), d);
    assert.deepEqual(dump(join(dir, "full.db")), dump(src));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exportDelta: solo lo posterior a la marca de agua menos el solape", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  try {
    const db = makeDb(join(dir, "live.db"));
    for (let h = 0; h < 10; h++) addHour(db, h);
    const hw = watermarks(db);
    addHour(db, 10);
    const r = exportDelta(db, join(dir, "d.db"), hw);
    const d = new DatabaseSync(join(dir, "d.db"), { readOnly: true });
    const minTime = (d.prepare("SELECT min(time) v FROM agg_trades").get() as { v: number }).v;
    assert.ok(minTime > hw.trades - DELTA_OVERLAP_MS);
    // 1 h de solape + la hora nueva: muy por debajo de las 11 h de la base
    assert.ok((d.prepare("SELECT count(*) n FROM agg_trades").get() as { n: number }).n <= 61 + 60);
    d.close();
    assert.equal(r.hw.trades, watermarks(db).trades);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseMemoryStat lee el memory.stat de cgroup", () => {
  assert.deepEqual(parseMemoryStat(["anon 104857600", "file 2147483648", "bad x", ""].join("\n")), { anon: 104857600, file: 2147483648 });
});

test("shouldMoveLatest: una base vaciada no pisa el puntero de restauracion", () => {
  assert.equal(shouldMoveLatest(undefined, 0), true); // primera copia
  assert.equal(shouldMoveLatest(null, 5), true);
  assert.equal(shouldMoveLatest(260, 261), true);
  assert.equal(shouldMoveLatest(260, 260), true);
  assert.equal(shouldMoveLatest(260, 0), false); // el caso del 27 nov: volumen perdido
});
