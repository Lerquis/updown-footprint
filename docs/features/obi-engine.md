# Motor O (prueba del OBI) y su control R

**Estado**: implementada (1 dic 2026), **papel por defecto**: puede comprar con dinero real solo si se elige en el interruptor de [live-trading](live-trading.md) (para medir el delay); no entra en el check maker. Decisión: [ADR 0024](../decisions/0024-eliminar-motor-m-y-motor-o-obi.md).

**Objetivo**: medir si el desequilibrio del libro ([obi.md](obi.md)) aporta algo a la probabilidad de Up **sin que el motor dependa solo del OBI**. Por eso hay dos motores idénticos salvo en una cosa:

| Motor | Qué mueve su probabilidad |
|---|---|
| **O** | distancia al price to beat + tiempo que falta + **OBI** |
| **R** (control) | distancia al price to beat + tiempo que falta (el OBI vale 0) |

**Lo que aporta el OBI es la diferencia O − R** en los mismos markets, con los mismos datos y el mismo instante de decisión. Comparar O solo contra A o C no sirve: ellos usan el flujo del footprint y el CVD, no distancia y tiempo a secas.

## Cómo funciona
- Son motores cronometrados como C (`TimedEngine`, modo `asOf`, segundo de Binance + 150 ms; **R a + 0 ms**, `PM_ENGINE_R_DELAY_MS`): mismos datos «a fecha», misma estrategia (`serverStrategy`: EV por token, Kelly, comisión, margen de salida, calentamiento…), misma ejecución en papel al precio de la señal. Nada de eso cambia.
- La probabilidad ya depende de la distancia y del tiempo (modelo de [signal-engine](signal-engine.md)). El modelo tiene una entrada de «flujo» entre −1 y +1 que empuja la media un poco, y cuanto más tiempo queda, más espacio tiene para empujar. **A y C la llenan con el footprint y el CVD; O la llena con el OBI; R la deja en 0.**
- Cómo se convierte el OBI en esa entrada: se promedia el OBI (métrica `top5`, valor `mean` de cada segundo) de los **últimos 5 segundos completos** anteriores a la decisión, y se escala para que un OBI de **±0,5 valga el máximo (±1)**; más allá se corta. Sin muestras vale 0 y O queda igual que R. Todo es configurable (`PM_O_METRIC`, `PM_O_WINDOW_S`, `PM_O_FULL`) y sale solo de lo que se guarda (`obi_samples`): se puede reproducir un market.
- **Ganancia propia (`PM_O_GAIN`, por defecto 1):** el `flowGain` de A y C (0,3) está calibrado para el footprint; con el OBI movía la probabilidad 1–2 puntos y O era indistinguible de R. O usa su propia ganancia, unas tres veces mayor (con OBI +0,4 y 90 s por delante, ~15–20 puntos antes de mezclar con el mercado). Es un valor de prueba, no calibrado: subirlo o bajarlo cambia cuánto se nota el OBI.
- Cada motor usa el OBI de **su propia fuente** (spot con el libro de spot, futuros con el de futuros).

## Ejemplo (BTC, volatilidad 4 USD por raíz de segundo, probabilidad del modelo)
| Situación | R (sin OBI) | O con OBI +0,4 (más compra) | O con OBI −0,4 (más venta) |
|---|---|---|---|
| Faltan 90 s, precio 20 USD **por encima** del price to beat | 76 % | 81 % | 70 % |
| Faltan 90 s, precio 10 USD **por debajo** | 36 % | 43 % | 30 % |
| Faltan 30 s, precio 20 USD por encima | ~99,9 % | ~99,9 % | ~99,7 % |

Lectura: el OBI **inclina** la probabilidad (unos ±5–7 puntos con mucho tiempo por delante), pero **no manda**. Con poco tiempo y el precio ya lejos del price to beat, la distancia lo decide todo y el OBI no cambia nada. Esa es la forma de que O no dependa solo del OBI. (Probabilidad del modelo, antes de mezclarla con la del mercado; el motor decide con la mezcla.)

## Qué se guarda
- `engines.o` y `engines.r` en el JSON del market (muestras de 1 s y operaciones), igual que `engines.c`; columnas de resumen `o_*` y `r_*` en `markets` (se crean solas al abrir la base). Los markets anteriores no los traen (se muestran como 0 operaciones).
- `params.obi`: la configuración con que se generó el market.
- `PmPoint.flow` de O es el flujo que sale del OBI; el de R es 0. Los markets de O y R solo se pueden reproducir con las `obi_samples` de esa fuente.
- No hace falta nueva generación de base ni subir `ENGINE_VERSION`: A y C no cambian.

## Frontend
O y R salen como dos motores más (`ENGINE_IDS` = a, c, o, r): su sección de P(Up) frente al mercado en la gráfica de Polymarket (en la de O, R va encima como línea naranja punteada: la distancia entre las dos es lo que pone el OBI) (con el OBI justo debajo del precio de los tokens), columnas en el historial y en el comparador spot/futures, y su registro en el drawer de motores. Nombres en `lib/engines.ts`.

## Cómo juzgarlo (y la advertencia)
- Con cientos de markets, mirar **neto de O − neto de R** en los mismos markets, y cuántas entradas cambian de lado o de momento. Con decenas de markets es ruido.
- Un buen O − R en papel no garantiza nada en real: ver las notas de ejecución en [live-trading](live-trading.md).
- Si O no mejora a R, el OBI no aporta a este modelo (solo «distancia y tiempo»); entonces no vale la pena sumarlo a A ni a C.

## Pendiente / ideas
- Probar otras métricas y ventanas (`b10`, `w`, 3 s, 10 s) y la **variación** del OBI en lugar de su nivel.
- Un motor con OBI **y** footprint/CVD, solo si O supera a R.
