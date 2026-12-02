# Presión de mercado: OFI, intensidad de la cinta y liquidaciones

**Estado**: implementada (2 dic 2026). Se calcula, se guarda cada segundo y se grafica bajo el OBI en la gráfica de Polymarket. **Ningún motor la lee** ([ADR 0025](../decisions/0025-presion-observacional.md)).

**Objetivo**: ver si lo que mueve los tokens Up/Down aparece *antes* en tres lecturas distintas del flujo de Binance: lo que cambia en el top of book (OFI), un pico anómalo de ejecuciones (cinta) y los cierres forzados (liquidaciones). Complementa al [OBI](obi.md): el OBI mide liquidez **en reposo**; esto mide **lo que cambia y lo que se ejecuta**.

## Qué se mide (una muestra por segundo, reloj de Binance)
Campos de `PressureSample` (`PRESSURE_FIELDS` en el protocolo):

| Lectura | Campos | Cómo |
|---|---|---|
| **OFI** | `ofi`, `ofiZ` | OFI del mejor nivel (Cont-Kukanov-Stoikov) entre cada par de actualizaciones del libro (~100 ms), sumado en el segundo, en activo base. `+` = entra compra o se retira venta en el top of book; `−` = lo contrario. Si los asks desaparecen (el mejor ask sube), cuenta como `+askQ` anterior. `ofiZ` = `ofi` entre el RMS de la ventana móvil (conserva el signo; no resta la media) |
| **Cinta** | `trades`, `buyVol`, `sellVol`, `tradesZ`, `volZ` | aggTrades por segundo y volumen agresor comprador/vendedor. `tradesZ` y `volZ` = z-score frente a la media y desviación de los **segundos anteriores** de la ventana móvil (por defecto 5 min, `PRESSURE_WINDOW_S`) |
| **Liquidaciones** | `liqBuy`, `liqSell`, `cascade` | USD liquidados en el segundo. `liqBuy` = compras forzadas (se liquidan **shorts**, empuja al alza); `liqSell` = ventas forzadas (se liquidan **longs**, empuja a la baja). `cascade` = `+1`/`−1` si en los últimos `PRESSURE_LIQ_WINDOW_S` s (10) hay ≥ `PRESSURE_LIQ_MIN_EVENTS` (3) liquidaciones y ≥ `PRESSURE_LIQ_MIN_USD` (100 000 USD) en esa dirección, con ≥ `PRESSURE_LIQ_DOMINANCE` (2) veces lo de la contraria |

Notas que importan al leerlo:
- **`trades` cuenta aggTrades** (los trades agregados de Binance), no ejecuciones individuales: es la frecuencia que ve el resto del sistema.
- Los segundos sin trades cuentan como 0 en la media: la cinta quieta también es información, y sin ellos el z-score sobrestimaría los picos. Hasta tener `PRESSURE_MIN_SAMPLES` (30) segundos de historia, los z valen 0.
- **Liquidaciones solo en futures.** Spot no tiene ese stream: sus muestras llevan `liqBuy`, `liqSell` y `cascade` en 0, y la gráfica no dibuja esa sección (`liquidations: false` en el snapshot).
- El umbral de la cascada en USD es el mismo para BTC y ETH; ETH (hoy congelado) probablemente necesite uno menor.
- Binance emite como máximo una liquidación por segundo y símbolo en `@forceOrder`: en un mercado tranquilo pueden pasar minutos sin ninguna, por eso el cliente no tiene vigilante de silencio.

## Servidor
- `analysis/pressure.ts` (puro, prueba en `pressure.test.ts`): `topOfBook`, `ofiStep`, `RollingStats`, `detectCascade` y `PressureAggregator`.
- `binance/liquidationClient.ts`: `LiquidationClient` (`<symbol>@forceOrder`, reconexión exponencial) y `parseForceOrder` (normaliza el payload; el frontend nunca ve el crudo). Ruta **`wss://fstream.binance.com/market/ws`** (`BINANCE_FUTURES_LIQ_WS_URL`): comprobado que por `/public` y `/ws` conecta pero no llega nada.
- `source.ts`: en cada actualización del libro calcula el OFI frente a la lectura anterior (`perf.timed("…ofi")`); trades y liquidaciones entran **solo en vivo y con el libro sincronizado** (el relleno histórico no pasa por aquí: no hay libro de entonces y saldrían segundos con OFI 0). Si el libro se resincroniza, la primera lectura solo fija la referencia.
- El agregador cierra un segundo cuando el reloj de Binance (el mayor `time` visto en cualquier entrada) supera su final + `PRESSURE_GRACE_MS` (1,5 s): las tres entradas llegan con retrasos distintos. Entradas de un segundo ya cerrado se ignoran; tras un corte de más de 60 s no se rellenan segundos vacíos.
- Memoria: `SeriesHistory` de `RETENTION_MS` (15 min). Canal `/ws/pressure` ([protocol.md](../architecture/protocol.md#canal-wspressure-presión-de-mercado)).
- **Guardado**: tabla `pressure_samples` (`time` PK, `mid`, `v` = Float32 con `PRESSURE_FIELDS`, ≈ 40 bytes por segundo, ~3,5 MB al día por fuente y activo) en la base de la fuente. Va en los backups incrementales y completos (marca de agua `pressure`; un estado de backup anterior sin ella cuenta como 0). Sin nueva generación de base.
- `GET /api/pressure?from=&to=` (también `/api/futures/pressure`, `/api/eth/pressure`…): lo guardado, `to` exclusivo; por defecto la última hora, máximo 6 h.
- `/health` → `depth.liquidations`: estado de la conexión de liquidaciones (`null` en spot).

## Frontend
- `lib/usePressure.ts` (canal y `usePressureWindow`: en vivo sale de la memoria del canal; un market cerrado pide `GET /api/pressure`).
- `PolymarketChart` (prop `pressure`): tres secciones bajo el OBI, mismo eje (desde 60 s antes del market) y barras de 1 s:
  1. **OFI** (σ): barras de `ofiZ`, verde = presión compradora.
  2. **Cinta** (σ): barras = `volZ` (verde si compró más el agresor, rojo si vendió más), línea azul = `tradesZ`; banda tenue donde hay cascada.
  3. **Liquidaciones** (USD, solo futures): hacia arriba compras forzadas, hacia abajo ventas forzadas; banda de fondo en las cascadas.
  El detalle de cada segundo sale al pasar el ratón (`<title>`).

## Cómo leerlo (y lo que no hay que creerse)
- El OFI parpadea como el OBI cercano (órdenes que entran y salen): un segundo aislado no dice nada; interesan rachas del mismo signo, sobre todo si coinciden con un pico de cinta.
- Un pico de cinta (`volZ` / `tradesZ` ≳ 3σ) sin dirección clara (agresor comprador y vendedor parejos) es volatilidad, no dirección.
- Una cascada marca cierres forzados que ya ocurrieron: la hipótesis es que el movimiento sigue 10–30 s, no que lo anticipe.
- Todo esto es **hipótesis hasta medirlo** con datos guardados.

## Pendiente / ideas
- Estudio fuera de línea con `/api/pressure` y los markets guardados: correlación de `ofiZ`, `volZ` y `cascade` con el retorno del token a 1/3/5/30 s, spot frente a futures.
- OFI de varios niveles (top 5) además del mejor nivel.
- Umbral de cascada por activo.
- Si alguna lectura aporta frente al control R ([obi-engine](obi-engine.md)): sumarla a un motor de prueba, con un ADR nuevo.
