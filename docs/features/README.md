# Features

| Feature | Estado | Doc |
|---|---|---|
| Feed de AggTrades de Binance | Implementada | [aggtrades-feed.md](aggtrades-feed.md) |
| Gráfica Bookmap (heatmap + burbujas, zoom) | Implementada | [heatmap-bookmap.md](heatmap-bookmap.md) |
| Desequilibrio del libro (OBI): se calcula, se guarda cada segundo y se grafica; solo lo lee el motor de prueba O | Implementada (1 dic, ADR 0023) | [obi.md](obi.md) |
| Presión de mercado (OFI del mejor nivel, intensidad de la cinta con z-score y cascadas de liquidaciones): se calcula, se guarda cada segundo y se grafica bajo el OBI en Polymarket; ningún motor la lee | Implementada (2 dic, ADR 0025) | [pressure.md](pressure.md) |
| Footprint, CVD y señales (apilados, absorción, agotamiento, divergencias) | Implementada | [orderflow-signals.md](orderflow-signals.md) |
| Monitor de escenarios | Implementada (ya no se muestra en el dashboard; lo reemplaza el motor de señales) | [scenario-monitor.md](scenario-monitor.md) |
| Motor de señales de compra/venta Up/Down 5m + base de datos de markets | Implementada | [signal-engine.md](signal-engine.md) |
| Markets Polymarket BTC Up/Down 5m (en vivo + historial) | Implementada | [polymarket-markets.md](polymarket-markets.md) |
| Motores A y C (cronometrados, guardados; B eliminado) y drawer de decisiones | Implementada | [engines.md](engines.md) |
| Motor O (prueba del OBI: distancia + tiempo + OBI) y su control R, solo papel | Implementada (1 dic, ADR 0024) | [obi-engine.md](obi-engine.md) |
| Latencia al CLOB de Polymarket (cada 15 s, solo lectura) | Implementada | [latency.md](latency.md) |
| Replays del motor A con ejecución retrasada (0–3 s), página `/replays` | Implementada | [replays.md](replays.md) |
| Compras reales del motor A o C (interruptor por market y por fuente, proporcional o mínimo; ejecución taker o maker) | Implementada | [live-trading.md](live-trading.md) |
| ~~Motor M (maker)~~ | **Eliminado** (1 dic, ADR 0024), con sus datos. La ejecución maker de A y C sigue | [live-trading.md](live-trading.md) |
| Fuente futures (perpetuo USDⓈ-M) en paralelo a spot + comparativa `/compare` | Implementada | [futures-source.md](futures-source.md) |
| ETH como segundo activo (spot + futures, markets ETH Up/Down 5m) y página principal con BTC y ETH (rediseño claro/oscuro, bloques plegables, responsive) | Implementada; **el hueco ETH (que consumía Solana) está congelado** (1 dic, ADR 0022) | [eth-asset.md](eth-asset.md) |
| SS (Sol Strength): movimientos con fuerza de la P(Up) del motor C (variantes calibrada y base), con los tokens de BTC de referencia (solo informativo) | **Congelada** con Solana (1 dic, ADR 0022): el código sigue, no se calcula ni se guarda | [sol-strength.md](sol-strength.md) |
| Predict.fun BTC Up/Down 5m con los motores A y C (precio puntual, sin TWAP), mismo panel que Polymarket | **Desactivada** (código comentado, 2026-11-27) | [predict-markets.md](predict-markets.md) |

## Formato de un feature doc
`# Nombre` · **Estado** · **Objetivo** · **Servidor** (archivos/flujo) · **Frontend** (archivos) · **Protocolo** (enlace a `protocol.md`) · **Pendiente / ideas**.
