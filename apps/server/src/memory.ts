import { readFileSync } from "node:fs";

const MB = 1024 * 1024;
const r1 = (n: number) => Math.round((n / MB) * 10) / 10;

/** Lee `clave valor` de un memory.stat de cgroup */
export function parseMemoryStat(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const [k, v] = line.trim().split(/\s+/);
    if (k && v && /^\d+$/.test(v)) out[k] = Number(v);
  }
  return out;
}

const read = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * Memoria para /health (MB). `process`: la del proceso Node (si heapUsed crece sin parar, es una fuga). `container`: la del
 * cgroup (lo que grafica Railway), separada en `anon` (procesos) y `file` (cache de archivos del kernel: las bases SQLite y los
 * backups; se libera sola cuando hace falta). null fuera de Linux.
 */
export function memoryReport() {
  const m = process.memoryUsage();
  const proc = { rss: r1(m.rss), heapUsed: r1(m.heapUsed), heapTotal: r1(m.heapTotal), external: r1(m.external), arrayBuffers: r1(m.arrayBuffers) };
  // cgroup v2, y si no, v1
  const v2 = read("/sys/fs/cgroup/memory.stat");
  if (v2) {
    const s = parseMemoryStat(v2);
    const current = Number(read("/sys/fs/cgroup/memory.current") ?? NaN);
    return { process: proc, container: { current: Number.isFinite(current) ? r1(current) : null, anon: r1(s.anon ?? 0), file: r1(s.file ?? 0) } };
  }
  const v1 = read("/sys/fs/cgroup/memory/memory.stat");
  if (v1) {
    const s = parseMemoryStat(v1);
    const usage = Number(read("/sys/fs/cgroup/memory/memory.usage_in_bytes") ?? NaN);
    return { process: proc, container: { current: Number.isFinite(usage) ? r1(usage) : null, anon: r1(s.total_rss ?? s.rss ?? 0), file: r1(s.total_cache ?? s.cache ?? 0) } };
  }
  return { process: proc, container: null };
}
