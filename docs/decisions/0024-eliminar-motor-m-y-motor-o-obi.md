# 0024 — Se elimina el motor M y sus datos; nace el motor O (prueba del OBI) con su control R

- **Estado**: aceptada · 2026-12-01 · sustituye en parte a [0022](0022-motor-maker-ejecucion-maker-y-sol-congelado.md) (el motor M) y al punto 4 de [0023](0023-obi-solo-observacional.md)

## Contexto
- El motor M (maker en papel, con copia real) no está aportando nada, según el usuario. Añade código, un hilo de decisión cada 200 ms y ruido en los markets guardados.
- El OBI ya se calcula, se guarda y se grafica ([0023](0023-obi-solo-observacional.md)). El usuario quiere probarlo en un motor, pero que **no dependa solo del OBI**: debe tener en cuenta el tiempo que falta y la distancia al price to beat.

## Decisión
1. **Se elimina el motor M**: `makerEngine`, `paperMaker`, `makerRunner`, la copia real (`onMakerAction`), `PM_M_*`, el id `m`, `PmOrder`/`PmCancelReason`/`PmOrderStats`, el mensaje `order`, el selector «Motor M» y el dibujo de órdenes. **Se conserva** la ejecución maker de A y C (`RealBook`, `PM_LIVE_MAKER_TTL_MS`, `PM_LIVE_MAX_ORDERS`) y el check maker, que no son M.
2. **Se borra lo que M dejó guardado**: al abrir cada base, una sola vez (`PRAGMA user_version = 1`), se quita `engines.m` del JSON de cada market, se ponen a NULL sus columnas `m_*` y se retira la configuración del maker de `params`. Las columnas `m_*` quedan vacías (como `b_*`, `d_*` y `e_*` de otros motores eliminados). El archivo no se encoge hasta un `VACUUM`; las copias de seguridad anteriores en R2 conservan los datos hasta que caduquen por retención.
3. **Dos motores nuevos, solo de papel** ([obi-engine.md](../features/obi-engine.md)): **O** (distancia + tiempo + OBI) y **R** (control: lo mismo con el OBI en cero). Misma tubería que C (`TimedEngine`, «a fecha», +150 ms; R a +0 ms por decisión del usuario); lo único que cambia es la función que da el «flujo» (`TimedEngineOptions.flow`): O usa `obiScore`, R devuelve 0. Ids `o` y `r`.

## Alternativas descartadas
- **Un solo motor O sin control:** no se sabría qué parte del resultado es del OBI y cuál de «distancia y tiempo».
- **O con todo (OBI + footprint + CVD):** si mejora o empeora no se sabría por qué. Se hará después, solo si O supera a R.
- **Dejar el código de M comentado** (como Predict o Solana): el usuario pidió borrarlo y borrar sus datos «para no tener ruido».
- **Borrar las columnas `m_*`:** `DROP COLUMN` en bases que viajan por backups incrementales (`SELECT *`) complica las restauraciones; vacías no molestan.

## Consecuencias
- **Datos:** `engines.o`/`engines.r` en el JSON de cada market y columnas `o_*`/`r_*` (migración automática). Los markets anteriores no los traen. **Es destructivo para los datos de M**: no hay vuelta atrás salvo restaurando un backup anterior.
- **Protocolo:** `PmEngineId` = `a | c | o | r`; `PmSecondaryEngineId` = `c | o | r`; `LiveEngine` = `a | c`; `PmEngineInfo.kind` solo `taker`; desaparecen `PmOrder`, `PmCancelReason`, `PmOrderStats`, `PmEngineRun.orders/orderLog`, `PmLiveRun.orders`, el mensaje `order` y los bloqueos `quoting|adverse|flow|orders` de `PmBlock`.
- **Compras reales:** `LiveEngine` sigue siendo A o C; O y R nunca operan con dinero real.
- **El ADR 0023** sigue en pie salvo su punto 4: ahora **un motor (O) lee el OBI**, y solo en papel.
