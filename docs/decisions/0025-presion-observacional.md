# 0025 — Presión de mercado (OFI, cinta, liquidaciones): se guarda y se grafica, no entra en los motores

- **Estado**: aceptada · 2026-12-02

## Contexto
Además del [OBI](0023-obi-solo-observacional.md) (liquidez en reposo), hay tres lecturas del flujo de Binance que se citan como adelantadas al movimiento: el **order flow imbalance** del mejor nivel (qué se añade o se cancela en el top of book), la **intensidad de la cinta** (trades por segundo y volumen frente a su media móvil) y las **cascadas de liquidaciones** (`@forceOrder`). Igual que con el OBI, meterlas en los motores sin medirlas añadiría ruido al camino crítico.

## Decisión
1. Calcular las tres en el servidor y resumirlas en **una muestra por segundo** del reloj de Binance (`PressureSample`), con z-scores sobre una ventana móvil de 5 min configurable. Detalle: [pressure.md](../features/pressure.md).
2. Guardarlas en SQLite (`pressure_samples`) y servirlas por un canal propio `/ws/pressure` y por `GET /api/pressure`, igual que el OBI (un canal por tipo de dato).
3. Mostrarlas en la gráfica de Polymarket bajo el OBI (tres secciones, mismo eje).
4. **Ningún motor las lee.** Cambiarlo requiere un ADR nuevo con evidencia medida.
5. Las liquidaciones solo existen en futures; spot las lleva a 0 y no las dibuja.

## Alternativas descartadas
- **Un canal por lectura (OFI, cinta, liquidaciones):** las tres se miden por segundo, se guardan juntas y se alinean con el mismo eje; tres canales y tres tablas triplicarían el cableado sin ganar nada.
- **Z-score en el frontend:** el navegador solo ve 15 min y no puede calcularlo para un market guardado; además el cálculo debe ser el mismo en vivo y en histórico.
- **Alimentar la cinta con el relleno histórico de trades:** no hay libro de ese momento, y saldrían segundos con OFI 0 y mid 0 guardados como si fueran reales. Solo datos en vivo con el libro sincronizado.
- **Vigilante de silencio en el stream de liquidaciones:** un mercado tranquilo puede pasar minutos sin ninguna; reconectaría sin motivo.
- **Cascada por umbral fijo en eventos:** un solo evento enorme no es una cascada y muchos pequeños tampoco; se exige a la vez número de eventos, USD y dominancia sobre la dirección contraria.

## Consecuencias
- Un recorrido más de cada lado del libro por diff (~10/s y fuente), medido con `perf.timed`; si atrasa el event loop se ve en `/health` → `perf.slow`.
- Datos: tabla `pressure_samples` (~3,5 MB al día por fuente y activo); entra en los backups (marca de agua `pressure`). Sin nueva generación de base.
- Una conexión WS más por fuente futures (`@forceOrder`, ruta `/market/ws`).
- Protocolo: canal `pressure`, `PressureSample`, `PRESSURE_FIELDS`, `PressureServerMessage`, `PressureHistoryResponse`.
