# Desequilibrio del libro de órdenes (OBI)

**Estado**: implementada (1 dic 2026). Se guarda y se grafica; **el único que lo lee es el motor de prueba O, en papel** ([obi-engine](obi-engine.md), [ADR 0024](../decisions/0024-eliminar-motor-m-y-motor-o-obi.md)); A y C no lo usan ([ADR 0023](../decisions/0023-obi-solo-observacional.md)).

**Objetivo**: ver si el desequilibrio entre liquidez de compra y de venta en reposo se adelanta al movimiento del precio, para decidir después si sirve de dato a los motores. La pregunta que responde la gráfica: ¿cambia el OBI *antes* de que se mueva el precio, o a la vez?

## Qué se mide
`OBI = (bid − ask) / (bid + ask)` sobre la cantidad en reposo, en [−1, +1]. **+1 = solo compradores** esperando, −1 = solo vendedores. Cinco métricas (`OBI_METRICS` en el protocolo, en este orden):

| Métrica | Qué mira | Para qué sirve |
|---|---|---|
| `l1` | mejor bid vs mejor ask | la más rápida y la más ruidosa |
| `top5` | los 5 mejores niveles de cada lado | equilibrio entre rapidez y estabilidad |
| `b2` | liquidez a ≤ 2 bps (0,02 %) del mid | liquidez cercana, medida en distancia (no en niveles) |
| `b10` | liquidez a ≤ 10 bps (0,10 %) del mid | el límite de lo que cubre bien el libro de futures |
| `w` | como `b10` con peso lineal 1 → 0 desde el mid | lo pegado al precio pesa más |

No se usa ±0,5 %: el libro de futures no llega ahí y esa zona es la que más se usa para el spoofing.

## Servidor
- `analysis/obi.ts` (puro, prueba en `obi.test.ts`): `computeObi(bids, asks)` (un solo recorrido del libro, sin ordenar) y `ObiAggregator`.
- `DepthClient` emite `update` tras aplicar cada diff (~cada 100 ms). `source.ts` calcula entonces el OBI (envuelto en `perf.timed("…obi")`) y se lo da al agregador.
- **Una muestra por segundo** del reloj de Binance (`ObiSample`): `last` (valor al final del segundo, el que alinearía con los motores por segundo), `mean`, `min`, `max` de las actualizaciones de ese segundo, y el `mid`. Se entrega al llegar la primera lectura del segundo siguiente.
- Memoria: `SeriesHistory` de `RETENTION_MS` (15 min). Canal `/ws/obi` ([protocol.md](../architecture/protocol.md#canal-wsobi-desequilibrio-del-libro)).
- **Guardado**: tabla `obi_samples` (`time` PK, `mid`, `v` = Float32 `[last, mean, min, max] × métricas`, ≈ 100 bytes por segundo, unos 8 MB al día por fuente y activo) en la base de la fuente (`MarketStore.addObi` / `obiBetween`). Va en los backups incrementales y completos como `depth_columns`; un estado de backup anterior sin la marca `obi` se trata como 0 (exporta todo lo guardado la primera vez). No hace falta nueva generación de base (la tabla se crea sola).
- `GET /api/obi?from=&to=` (por fuente y activo, como el resto: `/api/futures/obi`, `/api/eth/obi`…): lo guardado, en ms del reloj de Binance, `to` exclusivo; por defecto la última hora, máximo 6 h. Para el estudio fuera de línea.

## Frontend
- `lib/useObi.ts` (canal) y `components/ObiChart.tsx` (canvas) debajo del CVD de `MarketDashboard`, con **el mismo eje de tiempo y zoom** (`ChartView`) que el precio y el CVD.
- Barras de 1 s: verde = más compra en reposo, rojo = más venta. Escala simétrica que se ajusta a lo visible (mínimo ±0,1).
- **También en la gráfica de Polymarket** (`PolymarketChart`, sección `obi` justo debajo del precio de los tokens Up/Down, mismo eje de los 5 min del market, barras de 1 s y escala simétrica). El eje arranca **60 s antes** del market (`OBI_LEAD_MS`), con una línea en el inicio, para ver si el libro ya venía inclinado al abrir; el resto de secciones queda vacío en ese tramo. Selector de métrica y de valor (final/media) en `PolymarketPanel`, independiente del de la gráfica del mapa. Market en vivo: sale de la memoria del canal; market cerrado: `lib/useObi.ts` → `useObiWindow` pide `GET /api/obi?from=<inicio>&to=<fin>` (lo guardado), así que se ve en cualquier market guardado desde que existe la tabla; los anteriores muestran «Sin OBI guardado». Etiquetas en `lib/obiLabels.ts`.
- Controles del mapa: métrica, valor del segundo (**Final** o **Media**) y **Precio** (superpone el mid con escala propia, para comparar cuándo cambia el OBI y cuándo se mueve el precio).

## Cómo leerlo (y lo que no hay que creerse)
- Un OBI que se inclina *seguido de* un movimiento del precio es la señal buscada. Uno que ya estaba inclinado y no pasa nada es lo normal.
- El OBI cercano (`l1`, `top5`) parpadea mucho: órdenes que entran y salen (spoofing). La media del segundo lo suaviza; el valor final es el comparable con los motores.
- La utilidad real es una hipótesis hasta medirla con datos guardados (OBI de hace 1, 3 y 5 s frente al movimiento posterior y el resultado de los markets de 5 min).

## Pendiente / ideas
- Complemento: [presión de mercado](pressure.md) (OFI del mejor nivel, cinta, liquidaciones) mide lo que *cambia y se ejecuta*; el OBI, lo que está *en reposo*.
- Estudio fuera de línea con `/api/obi` y los markets guardados (correlación con el retorno a 1/3/5/30 s; spot frente a futures).
- Variación del OBI (ahora − hace 1 s y 3 s) en la gráfica o como columna calculada.
- Si O supera a su control R ([obi-engine](obi-engine.md)): sumarlo a A o C como dato "a fecha", con un ADR nuevo.
