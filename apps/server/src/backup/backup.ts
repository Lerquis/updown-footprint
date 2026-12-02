import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { rename, rm, stat } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { createGunzip, createGzip } from "node:zlib";
import { S3Lite, type S3Config, type S3Object } from "./s3.js";

/**
 * Backups de la base SQLite a un bucket S3 (Cloudflare R2 recomendado) y restauracion al arrancar. Completos + incrementales (ADR 0021):
 * - Completo (`snapshot`): copia consistente con `VACUUM INTO` en un hilo aparte, gzip, `<prefix>polymarket-<fecha>.db.gz`;
 *   `<prefix>latest.json` apunta al ultimo. Uno cada `fullIntervalMs` (24 h).
 * - Incremental (`exportDelta`): cada `intervalMs` (1 h) y al apagar, solo las filas nuevas desde el anterior (con `DELTA_OVERLAP_MS`
 *   de solape) en `<prefix>delta/<nombre del completo>/delta-<fecha>.db.gz`. La base solo agrega filas, asi que completo + sus
 *   incrementales en orden = la base. El egreso por hora deja de crecer con el tamano de la base.
 * - Restaurar: el completo de `latest.json` + todos sus incrementales (`applyDelta`).
 * - Retencion: los completos de las ultimas `keepHours` h (minimo los 2 mas recientes) y los incrementales de esos completos.
 * - `latest.json` NUNCA retrocede: si un completo tiene menos markets que el anterior (la base se vacio, p. ej. el volumen se
 *   perdio), se sube igual pero el puntero no se mueve. Ver docs/guides/deployment.md y ADR 0013.
 */
export interface BackupConfig {
  s3: S3Config;
  /** carpeta de los backups dentro del bucket, p. ej. "updown/v2/" */
  prefix: string;
  /** carpeta del archivo final de bases anteriores, p. ej. "updown/archive/" */
  archivePrefix: string;
  /** cada cuanto se hace un backup (incremental si hay un completo reciente) */
  intervalMs: number;
  /** cada cuanto se hace un backup completo */
  fullIntervalMs: number;
  /** horas en que se conservan los completos (y sus incrementales); siempre quedan al menos los 2 mas recientes */
  keepHours: number;
}

export interface BackupItem {
  key: string;
  /** ms */
  lastModified: number;
}

const BACKUP_RE = /polymarket-[^/]*\.db\.gz$/;
/** completo directamente dentro del prefijo (no los incrementales de `delta/`) */
const isFull = (prefix: string, key: string) => key.startsWith(prefix) && /^polymarket-[^/]+\.db\.gz$/.test(key.slice(prefix.length));
/** `polymarket-2026-12-01T10-00-00-000Z.db.gz` → `polymarket-2026-12-01T10-00-00-000Z` */
const fullName = (key: string) => basename(key).replace(/\.db\.gz$/, "");
/** carpeta de los incrementales de un completo */
export const deltaFolder = (prefix: string, fullKey: string) => `${prefix}delta/${fullName(fullKey)}/`;

/** Solape de cada incremental con el anterior: cubre filas que llegan con hora vieja (relleno REST de `RETENTION_MS` al arrancar). */
export const DELTA_OVERLAP_MS = 60 * 60_000;

/**
 * Objetos a borrar: los completos fuera de las ultimas `keepHours` h (siempre quedan los 2 mas recientes) y los incrementales
 * cuyo completo se borra o ya no existe. Nunca borra los de `protect` (el de latest.json) ni nada que no sea una copia (latest.json, archivo, etc.).
 */
export function backupsToPrune(items: BackupItem[], now: number, keepHours: number, prefix = "", protect: string[] = []): string[] {
  const fulls = items.filter((i) => (prefix ? isFull(prefix, i.key) : BACKUP_RE.test(i.key) && !i.key.includes("/delta/"))).sort((a, b) => a.lastModified - b.lastModified);
  const keep = new Set(fulls.filter((f, i) => i >= fulls.length - 2 || now - f.lastModified < keepHours * 3600_000 || protect.includes(f.key)).map((f) => f.key));
  const prune = fulls.filter((f) => !keep.has(f.key)).map((f) => f.key);
  const keptFolders = new Set([...keep].map((k) => `/delta/${fullName(k)}/`));
  for (const i of items) {
    const m = /\/delta\/[^/]+\//.exec(i.key);
    if (m && !keptFolders.has(m[0])) prune.push(i.key);
  }
  return prune;
}

/** Marcas de agua de un backup: lo mas nuevo de cada tabla que ya quedo subido. */
export interface Watermarks {
  /** agg_trades.time (reloj de Binance) */
  trades: number;
  /** depth_columns.time */
  depth: number;
  /** obi_samples.time (ausente en el estado guardado por versiones anteriores: cuenta como 0) */
  obi: number;
  /** pressure_samples.time (ausente en el estado guardado por versiones anteriores: cuenta como 0) */
  pressure: number;
  /** markets.saved_at */
  markets: number;
}

/** Estado local (al lado de la base, en el volumen) de la cadena de backups en curso */
export interface BackupState {
  /** completo al que pertenecen los incrementales */
  full: string;
  fullAt: number;
  hw: Watermarks;
}

const TABLES = [
  { name: "agg_trades", col: "time", hw: "trades", replace: false },
  { name: "depth_columns", col: "time", hw: "depth", replace: false },
  { name: "obi_samples", col: "time", hw: "obi", replace: false },
  { name: "pressure_samples", col: "time", hw: "pressure", replace: false },
  { name: "markets", col: "saved_at", hw: "markets", replace: true },
] as const;

/** Lo mas nuevo de cada tabla (0 si no hay filas o tabla) */
export function watermarks(db: DatabaseSync, schema = "main"): Watermarks {
  const out: Watermarks = { trades: 0, depth: 0, obi: 0, pressure: 0, markets: 0 };
  for (const t of TABLES) {
    try {
      out[t.hw] = (db.prepare(`SELECT coalesce(max(${t.col}), 0) AS v FROM ${schema}.${t.name}`).get() as { v: number }).v;
    } catch {
      out[t.hw] = 0;
    }
  }
  return out;
}

/**
 * `exportDelta(src, outPath, since)`: escribe en `outPath` (archivo nuevo) las filas de `src` posteriores a `since` menos
 * `DELTA_OVERLAP_MS`, en una sola transaccion de lectura, y devuelve las marcas de agua de `src` en ese momento (las del
 * siguiente incremental). Es JS autocontenido porque tambien corre en un worker (`eval`): un solo texto para ambos caminos.
 */
const exportDeltaSource = `(src, outPath, since) => {
  const OVERLAP = ${DELTA_OVERLAP_MS};
  const TABLES = ${JSON.stringify(TABLES)};
  src.exec("PRAGMA busy_timeout = 10000");
  src.prepare("ATTACH DATABASE ? AS d").run(outPath);
  let rows = 0;
  try {
    src.exec("BEGIN");
    try {
      const hw = { trades: 0, depth: 0, obi: 0, pressure: 0, markets: 0 };
      for (const t of TABLES) {
        try { hw[t.hw] = src.prepare("SELECT coalesce(max(" + t.col + "), 0) AS v FROM main." + t.name).get().v; } catch { hw[t.hw] = 0; }
      }
      for (const t of TABLES) {
        if (!src.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?").get(t.name)) continue;
        src.exec("CREATE TABLE d." + t.name + " AS SELECT * FROM main." + t.name + " WHERE 0");
        rows += Number(src.prepare("INSERT INTO d." + t.name + " SELECT * FROM main." + t.name + " WHERE " + t.col + " > ?").run((since[t.hw] || 0) - OVERLAP).changes);
      }
      src.exec("COMMIT");
      return { hw, rows };
    } catch (e) { src.exec("ROLLBACK"); throw e; }
  } finally { src.exec("DETACH DATABASE d"); }
}`;

export const exportDelta = new Function(`return ${exportDeltaSource}`)() as (src: DatabaseSync, outPath: string, since: Watermarks) => { hw: Watermarks; rows: number };

/** Aplica un incremental a una base restaurada: trades y libro sin duplicar, markets reemplazados. Devuelve filas nuevas o cambiadas. */
export function applyDelta(dbPath: string, deltaPath: string): number {
  const db = new DatabaseSync(dbPath);
  let rows = 0;
  try {
    db.prepare("ATTACH DATABASE ? AS d").run(deltaPath);
    db.exec("BEGIN");
    try {
      for (const t of TABLES) {
        const cols = (s: string) => (db.prepare(`PRAGMA ${s}.table_info(${t.name})`).all() as { name: string }[]).map((c) => c.name);
        const inDelta = new Set(cols("d"));
        if (!inDelta.size) continue;
        // columnas comunes: un completo viejo y un incremental nuevo pueden diferir en columnas añadidas por migracion
        const common = cols("main").filter((c) => inDelta.has(c));
        if (!common.length) continue;
        const list = common.map((c) => `"${c}"`).join(", ");
        rows += Number(db.prepare(`INSERT OR ${t.replace ? "REPLACE" : "IGNORE"} INTO main.${t.name} (${list}) SELECT ${list} FROM d.${t.name}`).run().changes);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    db.exec("DETACH DATABASE d");
  } finally {
    db.close();
  }
  return rows;
}

/** `exportDelta` en un worker thread con su propia conexion (no bloquea el servidor). */
export function exportDeltaInWorker(dbPath: string, outPath: string, since: Watermarks): Promise<{ hw: Watermarks; rows: number }> {
  const code = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const exportDelta = ${exportDeltaSource};
    const db = new DatabaseSync(workerData.src);
    try { parentPort.postMessage(exportDelta(db, workerData.out, workerData.since)); } finally { db.close(); }
  `;
  return new Promise((resolve, reject) => {
    const w = new Worker(code, { eval: true, workerData: { src: dbPath, out: outPath, since } });
    w.once("message", (m: { hw: Watermarks; rows: number }) => resolve(m));
    w.once("error", reject);
    w.once("exit", (c) => (c === 0 ? undefined : reject(new Error(`delta worker exit ${c}`))));
  });
}

/** El puntero de restauracion solo avanza si la copia nueva no tiene menos markets que la que apunta (una base vaciada no lo pisa). */
export function shouldMoveLatest(prevMarkets: number | null | undefined, newMarkets: number): boolean {
  return prevMarkets == null || newMarkets >= prevMarkets;
}

/** Markets guardados en un archivo SQLite (0 si no hay tabla) */
function countMarkets(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM markets").get() as { n: number }).n;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

const LATEST = "latest.json";

/** Copia consistente de la base con `VACUUM INTO`, en un worker thread con su propia conexion (solo lee). */
export function snapshot(dbPath: string, outPath: string): Promise<void> {
  const code = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.src);
    db.exec("PRAGMA busy_timeout = 10000");
    try { db.prepare("VACUUM INTO ?").run(workerData.out); } finally { db.close(); }
    parentPort.postMessage("ok");
  `;
  return new Promise((resolve, reject) => {
    const w = new Worker(code, { eval: true, workerData: { src: dbPath, out: outPath } });
    w.once("message", () => resolve());
    w.once("error", reject);
    w.once("exit", (c) => (c === 0 ? resolve() : reject(new Error(`snapshot worker exit ${c}`))));
  });
}

const gzip = (from: string, to: string) => pipeline(createReadStream(from), createGzip({ level: 6 }), createWriteStream(to));
const gunzip = (from: string, to: string) => pipeline(createReadStream(from), createGunzip(), createWriteStream(to));
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

export interface BackupResult {
  kind: "full" | "delta";
  key: string;
  bytes: number;
  /** completo: markets de la copia; incremental: filas exportadas */
  markets?: number;
  rows?: number;
}

export class DbBackup {
  private readonly s3: S3Lite;
  private timer: ReturnType<typeof setInterval> | undefined;
  private current: Promise<BackupResult> | null = null;
  /** estado de la cadena (completo + marcas de agua), en el volumen al lado de la base */
  private readonly stateFile: string;
  /** ultimo fallo (se muestra en /health para no depender de los logs) */
  lastError: { at: string; message: string } | null = null;
  /** archivo en el mismo volumen que la base con la fecha del ultimo backup correcto */
  private readonly stampFile: string;
  private readonly tmpDir: string;

  constructor(
    private readonly cfg: BackupConfig,
    private readonly dbPath: string,
  ) {
    this.s3 = new S3Lite(cfg.s3);
    this.stampFile = `${dbPath}.last-backup`;
    this.stateFile = `${dbPath}.backup-state.json`;
    // una carpeta por base: varias fuentes comparten `data/` y hacen el backup a la vez
    this.tmpDir = join(dirname(dbPath), "backup-tmp", basename(dbPath));
  }

  private key(name: string) {
    return `${this.cfg.prefix}${name}`;
  }

  /** ms del ultimo backup correcto (0 si nunca) */
  lastBackup(): number {
    try {
      return Number(readFileSync(this.stampFile, "utf8")) || 0;
    } catch {
      return 0;
    }
  }

  get running(): boolean {
    return this.current !== null;
  }

  /** Cadena en curso (null: el proximo backup sera completo) */
  state(): BackupState | null {
    try {
      const s = JSON.parse(readFileSync(this.stateFile, "utf8")) as BackupState;
      return s.full && s.hw ? s : null;
    } catch {
      return null;
    }
  }

  private saveState(s: BackupState): void {
    writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(s));
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  /** Completo si no hay cadena o si el completo tiene `fullIntervalMs`; si no, incremental. */
  nextKind(now = Date.now()): "full" | "delta" {
    const s = this.state();
    return !s || now - s.fullAt >= this.cfg.fullIntervalMs ? "full" : "delta";
  }

  /** Hace un backup ahora (si ya hay uno en curso, devuelve ese): completo o incremental segun `nextKind`. */
  run(kind: "full" | "delta" = this.nextKind()): Promise<BackupResult> {
    this.current ??= (kind === "delta" ? this.doDelta() : this.doRun())
      .then((r) => {
        this.lastError = null;
        return r;
      })
      .catch((e: unknown) => {
        this.lastError = { at: new Date().toISOString(), message: e instanceof Error ? e.message : String(e) };
        throw e;
      })
      .finally(() => (this.current = null));
    return this.current;
  }

  /** Incremental: filas nuevas desde las marcas de agua de la cadena → gzip → `delta/<completo>/`. Si falla, la cadena no avanza. */
  private async doDelta(): Promise<BackupResult> {
    const st = this.state();
    if (!st) return this.doRun();
    const t0 = Date.now();
    const raw = join(this.tmpDir, "delta.db");
    const gz = `${raw}.gz`;
    try {
      await rm(this.tmpDir, { recursive: true, force: true });
      mkdirSync(this.tmpDir, { recursive: true });
      const { hw, rows } = await exportDeltaInWorker(this.dbPath, raw, st.hw);
      await gzip(raw, gz);
      const bytes = (await stat(gz)).size;
      const key = `${deltaFolder(this.cfg.prefix, st.full)}delta-${new Date().toISOString().replace(/[:.]/g, "-")}.db.gz`;
      await this.s3.putFile(key, gz);
      this.saveState({ ...st, hw });
      writeFileSync(this.stampFile, String(Date.now()));
      console.log(`[backup] incremental ${key} (${mb(bytes)}, ${rows} filas) en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return { kind: "delta", key, bytes, rows };
    } finally {
      await rm(this.tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async doRun(): Promise<BackupResult> {
    const t0 = Date.now();
    const raw = join(this.tmpDir, "snapshot.db");
    const gz = `${raw}.gz`;
    try {
      await rm(this.tmpDir, { recursive: true, force: true });
      mkdirSync(this.tmpDir, { recursive: true });
      await snapshot(this.dbPath, raw);
      const markets = countMarkets(raw);
      const snapDb = new DatabaseSync(raw, { readOnly: true });
      const hw = (() => {
        try {
          return watermarks(snapDb);
        } finally {
          snapDb.close();
        }
      })();
      await gzip(raw, gz);
      const bytes = (await stat(gz)).size;
      const key = this.key(`polymarket-${new Date().toISOString().replace(/[:.]/g, "-")}.db.gz`);
      await this.s3.putFile(key, gz);
      const prev = await this.s3
        .getText(this.key(LATEST))
        .then((t) => (t ? (JSON.parse(t) as { markets?: number }) : null))
        .catch(() => null);
      if (shouldMoveLatest(prev?.markets, markets)) {
        await this.s3.putBuffer(this.key(LATEST), Buffer.from(JSON.stringify({ key, bytes, markets, at: Date.now() })), "application/json");
      } else {
        console.error(`[backup] !!! la copia tiene ${markets} markets y la anterior ${prev?.markets}: la base parece vaciada. Se sube pero latest.json NO se mueve.`);
      }
      this.saveState({ full: key, fullAt: Date.now(), hw });
      writeFileSync(this.stampFile, String(Date.now()));
      console.log(`[backup] completo ${key} (${mb(bytes)} comprimido, ${markets} markets) en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      await this.prune().catch((e) => console.error(`[backup] retencion: ${e instanceof Error ? e.message : e}`));
      return { kind: "full", key, bytes, markets };
    } finally {
      await rm(this.tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Borra las copias que sobran segun la retencion (`backupsToPrune`). Solo dentro de `prefix`. */
  private async prune(): Promise<void> {
    const items: S3Object[] = await this.s3.list(this.cfg.prefix);
    const latest = await this.s3.getText(this.key(LATEST)).catch(() => null);
    const protect = latest ? [(JSON.parse(latest) as { key: string }).key] : [];
    const doomed = backupsToPrune(items, Date.now(), this.cfg.keepHours, this.cfg.prefix, protect);
    for (const k of doomed) await this.s3.delete(k);
    if (doomed.length) console.log(`[backup] retencion: ${doomed.length} copias antiguas borradas`);
  }

  /**
   * Sube UNA vez una copia de otra base (la de la generacion anterior) a `archivePrefix<nombre>.db.gz` y deja una marca
   * `<base>.archived` al lado para no repetirlo. No borra ni modifica esa base. Devuelve la clave o null si no habia nada que archivar.
   */
  async archiveOnce(srcPath: string, label: string): Promise<string | null> {
    const mark = `${srcPath}.archived`;
    if (!existsSync(srcPath) || existsSync(mark)) return null;
    const t0 = Date.now();
    const dir = join(dirname(srcPath), "archive-tmp");
    const raw = join(dir, "archive.db");
    const gz = `${raw}.gz`;
    try {
      await rm(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      await snapshot(srcPath, raw);
      await gzip(raw, gz);
      const bytes = (await stat(gz)).size;
      const key = `${this.cfg.archivePrefix}polymarket-${label}-${new Date().toISOString().replace(/[:.]/g, "-")}.db.gz`;
      await this.s3.putFile(key, gz);
      writeFileSync(mark, JSON.stringify({ key, bytes, at: Date.now() }));
      console.log(`[backup] base anterior archivada en ${key} (${mb(bytes)}) en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return key;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Programa backups cada `intervalMs` (comprueba cada 10 min; el primero, si toca, 2 min despues de arrancar). */
  start(): void {
    const tick = () => {
      if (this.running || Date.now() - this.lastBackup() < this.cfg.intervalMs) return;
      this.run().catch((e) => console.error(`[backup] fallo: ${e instanceof Error ? e.message : e}`));
    };
    setTimeout(tick, 2 * 60_000).unref();
    this.timer = setInterval(tick, 10 * 60_000);
    this.timer.unref();
    console.log(`[backup] activo: s3://${this.cfg.s3.bucket}/${this.cfg.prefix} cada ${this.cfg.intervalMs / 3600_000} h (completo cada ${this.cfg.fullIntervalMs / 3600_000} h)`);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /**
   * Si la base no existe, la descarga del ultimo backup (`latest.json`, o `key` concreto).
   * Devuelve true si restauro. Nunca sobrescribe una base existente.
   */
  async restoreIfMissing(key?: string): Promise<boolean> {
    if (existsSync(this.dbPath)) return false;
    let target = key;
    if (!target) {
      const latest = await this.s3.getText(this.key(LATEST));
      if (!latest) {
        console.log("[backup] no hay base local ni backup previo: se empieza una base nueva");
        return false;
      }
      target = (JSON.parse(latest) as { key: string }).key;
    }
    const t0 = Date.now();
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const gz = `${this.dbPath}.restore.gz`;
    const tmp = `${this.dbPath}.restore`;
    const dgz = `${this.dbPath}.restore-delta.gz`;
    const draw = `${this.dbPath}.restore-delta`;
    try {
      await this.s3.getToFile(target, gz);
      await gunzip(gz, tmp);
      // los incrementales de ese completo, en orden (el nombre lleva la fecha ISO)
      const deltas = target.startsWith(this.cfg.prefix)
        ? (await this.s3.list(deltaFolder(this.cfg.prefix, target))).map((o) => o.key).filter((k) => k.endsWith(".db.gz")).sort()
        : [];
      let rows = 0;
      for (const k of deltas) {
        await this.s3.getToFile(k, dgz);
        await gunzip(dgz, draw);
        rows += applyDelta(tmp, draw);
        await rm(draw, { force: true });
      }
      await rename(tmp, this.dbPath);
      // cadena nueva: el proximo backup sera completo
      await rm(this.stateFile, { force: true });
      console.log(
        `[backup] base restaurada desde ${target} + ${deltas.length} incrementales (${rows} filas) (${mb((await stat(this.dbPath)).size)}) en ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      );
      return true;
    } finally {
      await rm(gz, { force: true });
      await rm(tmp, { force: true });
      await rm(dgz, { force: true });
      await rm(draw, { force: true });
    }
  }
}
