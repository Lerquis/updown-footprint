import type { DepthColumn } from "@updown/protocol";

/** Ring buffer de las últimas `max` muestras de una serie (columnas del heatmap, muestras del OBI...). */
export class SeriesHistory<T> {
  private items: T[] = [];
  constructor(private readonly max: number) {}

  push(c: T): void {
    this.items.push(c);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }

  snapshot(): T[] {
    return this.items.slice();
  }

  /** Contenido sin copiarlo (solo lectura; antiguo -> reciente). `snapshot()` si hay que conservarlo. */
  view(): readonly T[] {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }
}

/** Columnas del heatmap (1 por intervalo de muestreo). */
export class DepthHistory extends SeriesHistory<DepthColumn> {}
