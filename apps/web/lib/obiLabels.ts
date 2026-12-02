import type { ObiMetric } from "@updown/protocol";

/** Nombres de las métricas del OBI (orden y definición: `OBI_METRICS` y docs/features/obi.md) */
export const OBI_LABEL: Record<ObiMetric, { label: string; title: string }> = {
  l1: { label: "Mejor nivel", title: "Mejor bid contra mejor ask: la más rápida y la más ruidosa" },
  top5: { label: "Top 5", title: "Los 5 mejores niveles de cada lado" },
  b2: { label: "±2 bps", title: "Liquidez a menos de 0,02 % del precio" },
  b10: { label: "±10 bps", title: "Liquidez a menos de 0,10 % del precio" },
  w: { label: "Ponderado", title: "±10 bps, pesando más lo que está más cerca del precio" },
};

/** Valor de cada segundo que se dibuja */
export const OBI_STATS = [
  { value: "last", label: "Final", title: "Valor al final de cada segundo (el que alinea con los motores)" },
  { value: "mean", label: "Media", title: "Media de las actualizaciones de cada segundo (filtra el parpadeo)" },
] as const;
