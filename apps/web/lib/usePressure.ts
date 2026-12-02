"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CHANNELS, type PressureHistoryResponse, type PressureSample, type PressureServerMessage, type UpstreamState } from "@updown/protocol";
import { useApiUrl, useWsChannel, type LinkState } from "./useWsChannel";

export interface PressureView {
  /** Antiguo -> reciente, una por segundo */
  samples: PressureSample[];
  /** false en spot: no hay stream de liquidaciones */
  liquidations: boolean;
  link: LinkState;
  upstream: UpstreamState;
}

/** Canal /ws/pressure: OFI del libro, intensidad de la cinta y liquidaciones, una muestra por segundo (memoria = la del servidor). Solo para visualizar. */
export function usePressure(): PressureView {
  const [samples, setSamples] = useState<PressureSample[]>([]);
  const [liquidations, setLiquidations] = useState(false);
  const [upstream, setUpstream] = useState<UpstreamState>("connecting");
  const retention = useRef(15 * 60_000);

  const link = useWsChannel<PressureServerMessage>(CHANNELS.pressure, (msg) => {
    switch (msg.type) {
      case "snapshot":
        retention.current = msg.retentionMs;
        setLiquidations(msg.liquidations);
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

  return { samples, liquidations, link, upstream };
}

/**
 * Muestras de presión de una ventana (el market elegido). En vivo salen de la memoria del canal; de un market ya cerrado se piden al
 * servidor (`GET /api/pressure`, lo guardado), porque la memoria solo guarda los últimos minutos.
 */
export function usePressureWindow(start: number | null, end: number | null, live: boolean, liveSamples: PressureSample[]): PressureSample[] {
  const apiUrl = useApiUrl();
  const [fetched, setFetched] = useState<{ key: string; samples: PressureSample[] } | null>(null);
  const key = start === null || end === null ? "" : `${start}-${end}`;
  useEffect(() => {
    if (live || !key || start === null || end === null) return;
    let cancelled = false;
    fetch(`${apiUrl("/api/pressure")}?from=${start}&to=${end}`)
      .then((r) => (r.ok ? (r.json() as Promise<PressureHistoryResponse>) : null))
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
