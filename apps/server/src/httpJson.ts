import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";

/** Por debajo de este tamaño no compensa comprimir */
const MIN_GZIP_BYTES = 1024;

/**
 * Cuerpo y cabeceras de una respuesta JSON: con gzip si el cliente lo acepta y el cuerpo es grande. Pura (prueba en `httpJson.test.ts`).
 * Las listas de markets pesan cientos de KB de JSON repetitivo (comprime ~10x) y el frontend las pide cada pocos minutos: sin
 * comprimir eran la mayor parte del egress de Railway (docs/guides/deployment.md#costos).
 */
export function encodeJson(acceptEncoding: string | undefined, json: string): { headers: Record<string, string | number>; payload: string | Buffer } {
  const base = { "content-type": "application/json", vary: "Accept-Encoding" };
  if (json.length >= MIN_GZIP_BYTES && /\bgzip\b/i.test(acceptEncoding ?? "")) {
    const payload = gzipSync(json, { level: 4 });
    return { headers: { ...base, "content-encoding": "gzip", "content-length": payload.length }, payload };
  }
  return { headers: base, payload: json };
}

/** Responde con JSON (comprimido si procede). `headers` extra (CORS, etc.) se mezclan. */
export function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const e = encodeJson(typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : undefined, JSON.stringify(body));
  res.writeHead(status, { ...headers, ...e.headers });
  res.end(e.payload);
}
