# Despliegue del servidor en Railway (con backups a R2)

El servidor es quien recoge los datos 24 h (Binance, Polymarket), así que es él quien va a la nube, no solo la base. Decisión: [ADR 0009](../decisions/0009-railway-volumen-y-backups-r2.md).

```
Railway (región Amsterdam)                       Cloudflare R2
┌─────────────────────────────────┐   backup     ┌──────────────────────────┐
│ servicio "server" (Docker)      │ ───────────▶ │ updown/v2/polymarket-<fecha> │
│  node --import tsx src/index.ts │ cada 1 h y   │ updown/v2/latest.json        │
│  Volume /data/polymarket.db     │ ◀─────────── │                           │
└─────────────────────────────────┘  restaurar   └──────────────────────────┘
          ▲ wss:// + https:// (/ws/*, /api/markets)    (si el volumen está vacío)
          │
     frontend (apps/web)
```

- **Base**: la misma SQLite de siempre, en un **Volume** de Railway montado en `/data` (`PM_DB_PATH=/data/polymarket.db`, ya fijado en el Dockerfile; el archivo real lleva la generación: `/data/polymarket-v2.db`). Sin cambios de código respecto a local.
- **Backup**: una copia **completa** al día (`BACKUP_FULL_H`, consistente con `VACUUM INTO` en un hilo aparte, comprimida) y cada `BACKUP_INTERVAL_H` (1 h) **y al apagar** (SIGTERM antes de cada deploy) un **incremental** con solo las filas nuevas (`<prefijo>delta/<completo>/`). Restaurar = completo + sus incrementales. `latest.json` apunta al último completo, pero **nunca retrocede**: una copia con menos markets (base vaciada) no lo mueve. Retención: completos de 48 h (mínimo 2) con sus incrementales; nada más antiguo. Ver [ADR 0013](../decisions/0013-backups-horarios-y-al-apagar.md) y [ADR 0021](../decisions/0021-backups-incrementales.md).
- **Comprobar**: `GET /health` → `db.onVolume` debe ser `true` en Railway, `db.backup.last` reciente y `polymarket.saved` creciendo. `resources.process.heapUsed` plano = sin fuga (lo que crece en `resources.container.file` es caché de archivos del kernel, se libera sola). `live.openOrders` = órdenes maker reales vivas (deben ser 0 con el interruptor apagado). `perf` = salud del event loop (retraso, operaciones lentas, pasos de motores tarde; ver [live-trading](../features/live-trading.md#dónde-se-pierde-el-tiempo)). **Antes de cada deploy**, mirar que `saved` > 0 y `db.backup.last` tenga menos de 1 h.
- **Restauración**: con `PM_DB_RESTORE=true`, si al arrancar **no existe** la base, se descarga la última copia antes de abrirla. Nunca sobrescribe una base existente.
- Todo lo de backup se desactiva solo si faltan las variables `BACKUP_S3_*`: en local nada cambia.

## Monorepo
No es problema. El servicio de Railway usa la **raíz del repo** como contexto de build (necesita `package-lock.json` y `packages/protocol`), y la configuración vive en `apps/server/`:
- `apps/server/Dockerfile` — instala solo el workspace `@updown/server` (+ `@updown/protocol`); el frontend no se instala ni se construye.
- `apps/server/railway.json` — builder Docker, healthcheck `/health`, 1 réplica, reinicio siempre, y `watchPatterns` para que solo redespliegue si cambian `apps/server/**`, `packages/protocol/**` o el lockfile.
- `.dockerignore` (raíz) — deja fuera `node_modules`, `.env*`, `apps/server/data`, `.git`.

## 1. Bucket de backups (Cloudflare R2)
1. Cloudflare → R2 → crear bucket (p. ej. `updown-backups`), ubicación Europa.
2. R2 → *Manage API tokens* → token con permiso **Object Read & Write** limitado a ese bucket. Anotar *Access Key ID*, *Secret Access Key* y el endpoint `https://<account_id>.r2.cloudflarestorage.com`.
3. (Opcional) Regla de ciclo de vida del bucket: borrar objetos con prefijo `updown/v2/polymarket-` de más de 30 días (no tocar `updown/archive/`), para no acumular una copia completa por día.

Sirve cualquier almacenamiento compatible con S3 (Backblaze B2, AWS S3): solo cambian endpoint y región.

## 2. Subir la base actual (una vez)
Para no empezar de cero, se sube la base local al bucket y Railway la descarga al primer arranque.
1. Añadir en `apps/server/.env.local` (gitignored) las variables `BACKUP_S3_*` (tabla abajo).
2. `npm run backup -w @updown/server` → sube una copia de `data/polymarket-v2.db` (se puede hacer con el servidor local en marcha).

## 3. Servicio en Railway
1. *New project* → *Deploy from GitHub repo* → este repo.
2. Ajustes del servicio:
   - **Root directory**: vacío (raíz del repo).
   - **Config as code** (*Railway config file*): `/apps/server/railway.json`.
   - **Region**: Europe West (Amsterdam). El volumen debe estar en la misma región.
3. Click derecho en el servicio → *Attach volume* → mount path **`/data`**. Tamaño: la base crece ~190 MB/día sin comprimir (~5,5 GB/mes); ampliar el volumen cuando haga falta.
4. Variables (*Variables* del servicio; los secretos solo aquí, nunca en el repo):

| Variable | Valor |
|---|---|
| `PM_CLOB_API_KEY`, `PM_CLOB_SECRET`, `PM_CLOB_PASSPHRASE` | Las de `.env.local` (TWAP de Chainlink y latencia) |
| `PM_WALLET_PRIVATE_KEY`, `TRADING_PASSWORD` | Compras reales del motor A o C, con un interruptor en cada fuente (spot y futures) ([live-trading](../features/live-trading.md)): clave privada de la EOA firmante y contraseña del interruptor. Sin ellas, desactivado |
| `PM_SIGNER_ADDRESS`, `PM_FUNDER_ADDRESS` | Las de `.env.local`: signer y proxy wallet para la medida de latencia ([latency](../features/latency.md)). Sin ellas la orden de prueba responde 401 |
| `ALLOWED_ORIGIN` | URL del frontend, p. ej. `https://updown.vercel.app` (vacío = cualquier origen) |
| `BACKUP_S3_ENDPOINT` | `https://<account_id>.r2.cloudflarestorage.com` |
| `BACKUP_S3_BUCKET` | `updown-backups` |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | Token de R2 |
| `PM_DB_RESTORE` | `true` (descarga la última copia si el volumen está vacío). En Railway ya es el valor por defecto |
| `PM_DB_PATH` | **No definirla.** El Dockerfile ya usa `/data/polymarket.db`. Una ruta relativa (`data/...`) dejaba la base fuera del volumen ([ADR 0013](../decisions/0013-backups-horarios-y-al-apagar.md)); ahora el servidor la corrige sola, pero mejor no definirla |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | **No definirla** (o `180`): `railway.json` ya fija `drainingSeconds: 180` para que dé tiempo al backup final. Con `10` el backup al apagar se corta |

`PORT` lo pone Railway; el resto de variables tienen los mismos valores por defecto que en local ([development.md](development.md)).

5. *Settings → Networking → Generate domain*. Comprobar `https://<dominio>/health` (`ready: true`, `chainlink: connected`) y que el log diga `base restaurada desde …` y `N markets completos guardados`.

## 4. Pasar a la nube sin perder markets
1. Paso 2 (backup local) → paso 3 (deploy). Mientras ambos corren, cada uno guarda en su propia base.
2. Cuando el de Railway esté `ready`, parar el servidor local (o dejarlo solo para desarrollo). Los markets que el local guardó entre el backup y el deploy no están en la nube; si importan, repetir el paso 2 y re-desplegar con el volumen vacío **antes** de que Railway guarde nada propio.
3. Frontend: `NEXT_PUBLIC_WS_URL=wss://<dominio>` (la API se deriva: `https://<dominio>/api/markets`).

## Operación
- **Cada deploy reinicia el servidor** (con volumen solo hay 1 réplica): se pierde el market en curso y hay un hueco breve de aggTrades. Desplegar justo al empezar un market.
- **Backup manual**: igual que el paso 2, o reducir `BACKUP_INTERVAL_H`. Cada backup ocupa en disco temporal (`/data/backup-tmp`) una copia sin comprimir + la comprimida: el volumen necesita ~2× el tamaño de la base libre.
- **Restaurar en local** desde la nube: `npm run backup -w @updown/server -- restore` (solo si `data/polymarket-v2.db` no existe; con una clave concreta: `-- restore updown/v2/polymarket-<fecha>.db.gz`).
- **Archivo de la generación anterior**: al arrancar, si existe la base sin sufijo (`polymarket.db`) y no tiene marca `.archived`, se sube **una vez** a `updown/archive/polymarket-<railway|local>-<fecha>.db.gz` (también a mano: `npm run backup -w @updown/server -- archive`). No se borra ni se modifica ([ADR 0011](../decisions/0011-tres-motores-guardados-y-base-v2.md)).
- **Fuente futures** ([ADR 0016](../decisions/0016-fuente-futures-en-paralelo.md)):
  - Su base `/data/polymarket-futures-v2.db` va en el mismo volumen, con backups propios en `updown-futures/v2/` y restauración automática igual que spot.
  - `/health` → `futures.db` muestra su tamaño, si está en el volumen y su último backup.
  - Futures guarda más aggTrades que spot: **el volumen se llena antes**. Al apagar, los dos backups finales van a la vez y necesitan espacio temporal para las dos copias.
- **ETH** ([ADR 0018](../decisions/0018-eth-como-segundo-activo.md)): bases `/data/polymarket-eth-v2.db` y `/data/polymarket-eth-futures-v2.db` en el mismo volumen, backups en `updown-eth/v2/` y `updown-eth-futures/v2/`, misma restauración. `/health` → `eth.spot.db` y `eth.futures.db`. Son dos bases más: vigilar el volumen y el espacio temporal de los backups finales (van todos a la vez). `ETH_ENABLED=false` lo apaga.
- **Desastre** (volumen borrado): crear volumen nuevo en `/data` con `PM_DB_RESTORE=true` → arranca desde la última copia.

## Costos (Railway)
Medido el 2 dic 2026 sobre ~1 semana ($5,48): memoria $2,96, **egress $2,12 (42 GB)**, CPU $0,36, volumen $0,04. Lo que importa saber:
- **Egress = bytes que salen de Railway**: los WebSockets a los navegadores, las respuestas HTTP y las subidas a R2. Lo que entra (Binance, Polymarket) es gratis, así que la sonda de latencia (peticiones de ~1 KB cada 15 s) cuesta céntimos.
- **El mayor consumo era la lista de markets** (`GET /api/markets`, ~0,8 MB sin comprimir y creciendo ~160 KB al día) que cada pestaña pedía cada 60 s (~1,4 GB/día por pestaña). Arreglado el 2 dic: las respuestas JSON van con gzip (`httpJson.ts`, ~10× menos) y el frontend la pide al cerrar cada market y como respaldo cada 10 min (`useMarketRows`). Vigilar que no vuelva: cualquier consulta periódica del frontend debe ser pequeña o paginada.
- Un WebSocket de una pestaña de futures ronda 0,4 GB/día (con `perMessageDeflate`, solo mensajes > 1 KB), más ~1,4 MB de historial de Polymarket al abrir.
- **Memoria** ($2,96 de $5,48): de los ~2,2 GB del contenedor en `/health` solo ~220 MB son del proceso (`resources.process.rss`); ~1,95 GB son `resources.container.file` (caché de archivos). **Medido (2 dic): esa cifra no depende de lo que se hace al arrancar ni de los backups**: justo tras un redeploy ya vale lo mismo (1943 MB antes, 1937 MB a los 3 min). Se descartaron: el resumen de markets del constructor (0 MB leídos) y el `COUNT(*)` del log de arranque (se cambió por `approxTrades()`, que lee 0 MB, pero la caché no bajó). Por tanto subir `BACKUP_FULL_H` tampoco debería bajarla. Origen sin identificar (puede ser caché de la imagen/volumen que Railway no reinicia con el contenedor) y no está confirmado que Railway la facture entera: comparar la gráfica de RAM del proyecto con esta cifra antes de seguir. La única palanca segura que queda es reducir el tamaño de las bases (podar tablas viejas: trades, libro, OBI, presión), solo con copia local verificada.

## Variables de backup
| Variable | Defecto | Qué hace |
|---|---|---|
| `BACKUP_S3_ENDPOINT` / `BACKUP_S3_BUCKET` / `BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY` | vacío | Bucket S3/R2. Si falta alguna, no hay backups ni restauración |
| `BACKUP_S3_REGION` | `auto` | `auto` en R2; región real en S3/B2 |
| `BACKUP_PREFIX` | `updown/` | Carpeta base: los backups van a `<prefijo>v2/` (generación de la base) y el archivo de bases anteriores a `<prefijo>archive/`. Los de futures van aparte, a `updown-futures/v2/` |
| `BACKUP_INTERVAL_H` | `1` | Horas entre backups (se recuerda en `/data/<base>.last-backup`); además hay backup al apagar. Son incrementales salvo que toque completo |
| `BACKUP_FULL_H` | `24` | Horas entre backups completos (la cadena en curso está en `/data/<base>.backup-state.json`; si falta, el siguiente es completo) |
| `BACKUP_KEEP_H` | `48` | Horas en que se conservan los completos (siempre los 2 más recientes) y sus incrementales; nada más antiguo |
| `BACKUP_SHUTDOWN_TIMEOUT_S` | `150` | Máximo del backup final al apagar (menor que `drainingSeconds` 180) |
| `BACKUP_ENABLED` | `true` | `false`: no programar backups (la restauración y `npm run backup` siguen funcionando) |
| `PM_DB_RESTORE` | `false` | Al arrancar sin base, descargar la última copia |
