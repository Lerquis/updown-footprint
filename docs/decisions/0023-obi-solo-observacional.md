# 0023 — Order book imbalance (OBI): se guarda y se grafica, no entra en los motores

- **Estado**: aceptada · 2026-12-01 · el punto 4 (ningún motor lo lee) lo sustituye [0024](0024-eliminar-motor-m-y-motor-o-obi.md): lo lee el motor de prueba O, solo en papel

## Contexto
Se dice que el desequilibrio del libro es lo primero que anticipa hacia dónde irá el precio. Los motores A, C y M operan con cada milisegundo contado, y meter en ellos una señal sin probar añadiría ruido y trabajo en el camino crítico. El usuario quiere primero **ver** el dato y entender su impacto real.

## Decisión
1. Calcular el OBI en el servidor, en **cada diff del libro** (~100 ms), con cinco métricas (`l1`, `top5`, `b2`, `b10`, `w`; ver [obi.md](../features/obi.md)), y resumirlo en **una muestra por segundo** (`last`, `mean`, `min`, `max`, `mid`).
2. Guardarlo en SQLite (`obi_samples`) junto al resto de datos continuos y servirlo por un canal propio `/ws/obi` y por `GET /api/obi`.
3. Mostrarlo en una gráfica con el mismo eje de tiempo que el precio y el CVD.
4. **Ningún motor lo lee.** Cambiar eso requiere un ADR nuevo con evidencia medida.

## Alternativas descartadas
- **Calcularlo a partir de las columnas del heatmap guardadas:** mezclan bids y asks en un solo arreglo y agrupan niveles, así que `l1` y `top5` no se pueden recuperar. Hay que calcularlo con el libro completo en el momento.
- **Calcularlo en el navegador:** el frontend no ve el libro (regla 5) y el dato no se podría guardar.
- **Muestrear solo cada segundo (como el heatmap):** pierde el parpadeo (`min`/`max`) y obliga a elegir un valor puntual; con `last` y `mean` cubre tanto lo comparable con los motores como lo suavizado.
- **Banda de ±0,5 %:** el libro de futures no llega y es la zona más expuesta al spoofing.

## Consecuencias
- Un recorrido del libro por diff (~10 por segundo y fuente): medido con `perf.timed`; si algún día atrasa el event loop se ve en `/health` → `perf.slow`.
- Datos: tabla nueva `obi_samples` (≈ 8 MB al día por fuente y activo); entra en los backups (marca de agua `obi`). Sin nueva generación de base.
- Protocolo: canal `obi`, `ObiSample`, `ObiServerMessage`, `ObiHistoryResponse`.
