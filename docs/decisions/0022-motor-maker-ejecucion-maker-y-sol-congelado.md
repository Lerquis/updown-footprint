# 0022 — Motor M (maker), ejecución maker de A y C, y Solana congelada

- **Estado**: aceptada · 2026-12-01 · **el motor M (punto 3) se eliminó el mismo día** ([0024](0024-eliminar-motor-m-y-motor-o-obi.md)); siguen en pie Solana congelada, la ejecución maker de A y C y la higiene de órdenes

## Contexto
- Las órdenes taker reales tardan 0,6–4,5 s en `POST /order` (retención de taker de Polymarket en los markets cripto) y el precio se mueve 5–13¢ en contra en **todas** las operaciones (`Orden` 605–4.485 ms; nuestra parte, ~150 ms). Eso no se arregla desde nuestro lado.
- Una orden maker (límite post-only en reposo) no pasa por esa retención y no paga comisión. El motor E antiguo (maker, papel con cola real) dio +12 % de ROI en papel realista sobre 330 markets de BTC spot (+532 sobre 4.371 USDC) y +305 sobre 2.563 en futures, mientras que A/C, con papel optimista, daban +53 %. Se eliminó en el [ADR 0020](0020-eliminar-motores-d-y-e.md) por foco, no por resultado.
- El usuario pidió: congelar Solana, ejecutar con órdenes maker, y un motor diseñado para maker, para comparar cómo rinden el motor actual y el maker, con una lógica de cancelación que no deje órdenes sueltas.

## Decisión
1. **Solana congelada.** El hueco "ETH" (que consumía SOL, [ADR 0018](0018-eth-como-segundo-activo.md)) no se crea: ni Binance, ni Chainlink, ni markets, ni bases, ni backups. El código sigue en `index.ts` comentado con `// [SOL congelado]` (como Predict). La web deja de mostrarlo (`ACTIVE_ASSETS`). Las bases ya guardadas no se tocan.
2. **Ejecución maker.** `LiveTrader` puede ejecutar las señales de A y C como **maker** (post-only a mejor bid + 1 tick, cancelada a los 3 s; la venta no llenada sale taker) y replica con dinero real las órdenes del motor M. Las órdenes vivas las gestiona `RealBook`.
3. **Motor M (maker).** Misma probabilidad que A y C (para aislar la forma de ejecutar), decide cada 200 ms, cotiza solo con edge y flujo a favor y sin alejarse del mercado, y cancela por selección adversa. Papel con la cola real del libro. Se guarda como `engines.m`.
4. **Higiene de órdenes** como regla de diseño: una viva por lado y acción (máx. 4), cancelar antes de recolocar, histéresis, tiempo mínimo en el libro, espera entre órdenes, tope por market, caducidad, cancelación al acercarse el cierre / sin datos / sin canal de usuario / al apagar, tope de órdenes reales vivas, importe en reposo dentro del tope por market, y alarma si una cancelación falla.

## Alternativas descartadas
- **Recuperar el motor E tal cual:** usaba un modelo propio (deriva calibrada) que no se puede comparar con A/C, no tenía `maxBehind` (cotizaba órdenes lejos del mercado, pura selección adversa) y su cola recortaba el nivel entero sin trades (optimista).
- **Que M tenga su propio modelo de probabilidad:** habría mezclado dos cambios (el modelo y la ejecución) y no se sabría cuál explica la diferencia.
- **Ejecutar M solo en papel (como se hizo con E):** el papel no ve la prioridad real de la cola ni el efecto de las propias órdenes; la copia real, con importe mínimo, es la única prueba válida. Va detrás del mismo interruptor con contraseña y los mismos topes.
- **Borrar el código de SOL:** se congela comentado para poder reactivarlo.

## Consecuencias
- **Datos:** `engines.m` se añade al JSON del market y columnas `m_trades`/`m_invested`/`m_net` a `markets` (migración automática al abrir). No hace falta nueva generación de base ni subir `ENGINE_VERSION`: A y C no cambian. Los markets antiguos no traen `engines.m`.
- Los netos de papel de M (con cola, retraso y rechazos) y los de A/C (al precio de la señal) **no son comparables uno a uno**: la comparación justa es real contra real.
- **Riesgo real:** con M o con ejecución maker hay órdenes en el libro mientras el servidor no responde (el hilo principal bloqueado retrasa las cancelaciones). Tope: `PM_LIVE_MAX_MARKET_USD` (40) incluyendo lo que reservan las órdenes vivas, como mucho 4 órdenes vivas, y se cancela todo al caer el canal de usuario o apagar el servidor.
- Más trabajo en el hilo principal: M decide cada 200 ms (medido en `/health` → `perf`).
- `PmEngineId` pasa a `a | c | m` y `LiveEngine` a `a | c | m`; Predict (desactivado) no tiene M.
- La cola del papel es conservadora pero aproximada; el motor se ajustará con datos reales, no se calibró nada.
