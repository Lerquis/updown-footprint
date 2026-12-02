"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CHANNELS, OBI_METRICS, type ObiHistoryResponse, type ObiMetric, type ObiSample, type ObiServerMessage, type UpstreamState } from "@updown/protocol";
import { useApiUrl, useWsChannel, type LinkState } from "./useWsChannel";

export interface ObiView {
  /** orden de los arreglos de cada muestra */
  metrics: readonly ObiMetric[];
  /** Antiguo -> reciente, una por segundo */
  samples: ObiSample[];
  link: LinkState;
  upstream: UpstreamState;
}

/** Canal /ws/obi: desequilibrio del libro de órdenes, una muestra por segundo (memoria = la del servidor). Solo para visualizar. */
export function useObi(): ObiView {
  const [metrics, setMetrics] = useState<readonly ObiMetric[]>(OBI_METRICS);
  const [samples, setSamples] = useState<ObiSample[]>([]);
  const [upstream, setUpstream] = useState<UpstreamState>("connecting");
  const retention = useRef(15 * 60_000);

  const link = useWsChannel<ObiServerMessage>(CHANNELS.obi, (msg) => {
    switch (msg.type) {
      case "snapshot":
        retention.current = msg.retentionMs;
        setMetrics(msg.metrics);
        setSamples(msg.samples);
        setUpstream(msg.upstream);
        break;
      case "sample":
        setSamples((prev) => {
          const next = [...prev, msg.sample];
          const cutoff = msg.sample.time - retention.current;
          let drop = 0;
          while (drop < next.length && next[drop]!.time < cutoff) drop++;
          return drop ? next.slice(drop) : next;
        });
        break;
      case "status":
        setUpstream(msg.upstream);
        break;
    }
  });

  return { metrics, samples, link, upstream };
}

/**
 * Muestras del OBI de una ventana (el market elegido). En vivo salen de la memoria del canal; de un market ya cerrado se piden al servidor
 * (`GET /api/obi`, lo guardado), porque la memoria solo guarda los últimos minutos.
 */
export function useObiWindow(start: number | null, end: number | null, live: boolean, liveSamples: ObiSample[]): ObiSample[] {
  const apiUrl = useApiUrl();
  const [fetched, setFetched] = useState<{ key: string; samples: ObiSample[] } | null>(null);
  const key = start === null || end === null ? "" : `${start}-${end}`;
  useEffect(() => {
    if (live || !key || start === null || end === null) return;
    let cancelled = false;
    fetch(`${apiUrl("/api/obi")}?from=${start}&to=${end}`)
      .then((r) => (r.ok ? (r.json() as Promise<ObiHistoryResponse>) : null))
      .then((b) => !cancelled && setFetched({ key, samples: b?.samples ?? [] }))
      .catch(() => !cancelled && setFetched({ key, samples: [] }));
    return () => {
      cancelled = true;
    };
  }, [live, key, start, end, apiUrl]);
  return useMemo(() => {
    if (start === null || end === null) return [];
    if (!live) return fetched?.key === key ? fetched.samples : [];
    return liveSamples.filter((s) => s.time >= start && s.time < end);
  }, [live, liveSamples, fetched, key, start, end]);
}
