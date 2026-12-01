import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

/**
 * Salud del event loop para /health (docs/features/live-trading.md, "Dónde se pierde el tiempo").
 * Todo el servidor (4 fuentes, motores, canales, SQLite) comparte un solo hilo: si algo síncrono tarda, los pasos de los motores
 * (y con ellos las órdenes reales) se disparan tarde. Aquí se mide:
 *  - `loop`: retraso del event loop (histograma de Node; ventana que se reinicia cada `windowMs`) y su máximo desde el arranque.
 *  - `slow`: las últimas operaciones síncronas envueltas con `timed()` que superaron `slowMs` (nombre, ms, hora).
 *  - `steps`: pasos de motores que se ejecutaron tarde respecto a su instante (`T + delayMs`), por motor y fuente.
 */

const r1 = (n: number) => Math.round(n * 10) / 10;
const ns2ms = (n: number) => r1(n / 1e6);

export interface SlowOp {
  name: string;
  ms: number;
  /** hora de pared ISO (diagnóstico; no es un dato de mercado) */
  at: string;
}

export interface LateStats {
  /** pasos ejecutados más de `lateMs` tarde */
  late: number;
  /** pasos recuperados en bloque (el temporizador se saltó segundos) */
  catchUp: number;
  maxMs: number;
  last: { ms: number; at: string } | null;
}

export class PerfMonitor {
  private h: IntervalHistogram | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastWindow: { p50: number; p99: number; max: number; mean: number } | null = null;
  private maxEverMs = 0;
  private readonly slow: SlowOp[] = [];
  private readonly steps = new Map<string, LateStats>();
  private lastLog = new Map<string, number>();

  constructor(
    readonly slowMs = 50,
    readonly lateMs = 250,
    private readonly windowMs = 60_000,
    private readonly slowMax = 30,
  ) {}

  start(): void {
    if (this.h) return;
    this.h = monitorEventLoopDelay({ resolution: 10 });
    this.h.enable();
    this.timer = setInterval(() => this.roll(), this.windowMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.h?.disable();
    this.h = null;
  }

  private roll() {
    const h = this.h;
    if (!h || !h.count) return;
    this.lastWindow = { p50: ns2ms(h.percentile(50)), p99: ns2ms(h.percentile(99)), max: ns2ms(h.max), mean: ns2ms(h.mean) };
    this.maxEverMs = Math.max(this.maxEverMs, this.lastWindow.max);
    h.reset();
  }

  /** Ejecuta `fn` y, si tarda más de `slowMs`, la anota (y la registra en el log, como mucho una vez cada 10 s por nombre). */
  timed<T>(name: string, fn: () => T): T {
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      const ms = performance.now() - t0;
      if (ms >= this.slowMs) this.recordSlow(name, ms);
    }
  }

  recordSlow(name: string, ms: number): void {
    this.slow.push({ name, ms: r1(ms), at: new Date().toISOString() });
    if (this.slow.length > this.slowMax) this.slow.shift();
    this.logOnce(`slow:${name}`, `[perf] ${name} bloqueo el hilo ${r1(ms)} ms`);
  }

  /** Paso de un motor ejecutado `lateMs` ms después de su instante; `catchUp` = recuperado en bloque. */
  recordStep(key: string, lateMs: number, catchUp: boolean): void {
    if (lateMs < this.lateMs && !catchUp) return;
    let s = this.steps.get(key);
    if (!s) this.steps.set(key, (s = { late: 0, catchUp: 0, maxMs: 0, last: null }));
    if (lateMs >= this.lateMs) s.late++;
    if (catchUp) s.catchUp++;
    s.maxMs = Math.max(s.maxMs, r1(lateMs));
    s.last = { ms: r1(lateMs), at: new Date().toISOString() };
    if (lateMs >= 1000) this.logOnce(`step:${key}`, `[perf] paso del motor ${key} ${r1(lateMs)} ms tarde${catchUp ? " (recuperado)" : ""}`);
  }

  private logOnce(key: string, msg: string) {
    const now = Date.now();
    if (now - (this.lastLog.get(key) ?? 0) < 10_000) return;
    this.lastLog.set(key, now);
    console.warn(msg);
  }

  report() {
    const h = this.h;
    const current = h && h.count ? { p50: ns2ms(h.percentile(50)), p99: ns2ms(h.percentile(99)), max: ns2ms(h.max), mean: ns2ms(h.mean) } : null;
    return {
      loop: { windowS: this.windowMs / 1000, current, previous: this.lastWindow, maxEverMs: Math.max(this.maxEverMs, current?.max ?? 0) },
      slowMs: this.slowMs,
      slow: this.slow.slice().reverse(),
      lateMs: this.lateMs,
      steps: Object.fromEntries(this.steps),
    };
  }
}

/** Monitor único del proceso (un solo hilo para todas las fuentes) */
export const perf = new PerfMonitor();
