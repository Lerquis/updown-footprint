# 0021 — Backups incrementales y retención acotada

- **Estado**: aceptada · 2026-12-01 · modifica [ADR 0013](0013-backups-horarios-y-al-apagar.md) (frecuencia y retención; `latest.json` que nunca retrocede y el backup al apagar siguen)

## Contexto
Cada hora (y al apagar) se subía a R2 una copia **completa** de cada base. Las bases solo crecen (≈1.9 GB entre las 4 el 1 dic), así que el egreso de Railway crecía cada hora (~480 MB/h comprimidos, ~12 GB/día) y el costo con él. La retención (todo lo de 48 h + una por día **para siempre**) llevó el bucket a ~15 GB en 5 días, con crecimiento cuadrático. La lectura completa de las bases cada hora también llena la caché de archivos del contenedor (lo que Railway grafica como memoria).

## Decisión
- **Completo una vez al día** (`BACKUP_FULL_H`, 24): igual que antes (`VACUUM INTO` → gzip → `<prefijo>polymarket-<fecha>.db.gz`, `latest.json`).
- **Incremental cada hora y al apagar** (`BACKUP_INTERVAL_H`, 1): solo las filas nuevas desde el backup anterior, en `<prefijo>delta/<completo>/delta-<fecha>.db.gz`. La base solo agrega filas (`agg_trades` y `depth_columns` con `INSERT OR IGNORE`, cada market se guarda una vez), así que se filtra por marca de agua: `agg_trades.time`, `depth_columns.time`, `markets.saved_at`, con **1 h de solape** para cubrir filas que llegan con hora vieja (el relleno REST de `RETENTION_MS` al arrancar). Las marcas de agua viven en `/data/<base>.backup-state.json`; sin ese archivo (o con el completo vencido) el siguiente backup es completo.
- **Restaurar** = el completo de `latest.json` + sus incrementales en orden (`applyDelta`: trades y libro sin duplicar, markets reemplazados). Tras restaurar, el siguiente backup es completo.
- **Retención**: completos de las últimas `BACKUP_KEEP_H` (48) h, siempre al menos los 2 más recientes y el de `latest.json`; los incrementales de los completos que se borran se borran con ellos. Se elimina "uno por día para siempre": el histórico largo se guarda **fuera** (descarga local), no en el bucket.
- `/health` expone `resources` (proceso Node: `heapUsed`, `rss`; contenedor: `anon` vs `file` = caché de archivos) para distinguir una fuga de la caché del kernel, y en `db.backup` el tipo del siguiente backup (`next`) y la cadena en curso (`chain`).

## Consecuencias
- Egreso por hora ≈ lo nuevo de 2 h (~5 MB en BTC futures en vez de ~200 MB). El completo diario sigue creciendo con la base, pero una vez al día.
- Bucket acotado a ~2–3 completos + sus incrementales (~1–2 GB hoy).
- El backup al apagar (deploy) pasa a ser un incremental: segundos en vez de minutos.
- Una restauración descarga el completo + hasta 24 incrementales pequeños.
- `npm run replays` sigue leyendo solo completos (los incrementales están en `delta/`, que `pickSnapshots` no mira).
