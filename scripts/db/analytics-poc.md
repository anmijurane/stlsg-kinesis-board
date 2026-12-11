# PoC de análisis caliente y frío

## Preparación

1. Aplicar `analytics-schema.sql` una vez, fuera de la aplicación, con el rol propietario de la base.
2. Aprovisionar roles separados con privilegios mínimos (ver plantilla `analytics-roles.sql.example`):
   - Rol worker (`ANALYTICS_REFRESH_DATABASE_URL`): `SELECT` sobre las tablas fuente en `public` y DML únicamente en `analytics`.
   - Rol lector de la aplicación (`DATABASE_URL`): solo `SELECT` en las tablas requeridas de `public` y `USAGE` + `SELECT` en `analytics`.
3. Configurar `ANALYTICS_REFRESH_DATABASE_URL` en el entorno del proceso de refresco/backfill.
4. Ejecutar `npm run analytics:backfill` para completar la carga inicial de todas las fuentes hasta alcanzar los IDs máximos (por defecto en lotes de hasta 50 000 filas por transacción con reporte de avance).
5. Conservar `npm run analytics:refresh` de forma periódica (cada hora en cron). Cada ejecución incremental toma hasta `ANALYTICS_BATCHES_PER_SOURCE` lotes por fuente (por defecto uno, de hasta 20 000 filas), y guarda cursor y agregados en la misma transacción.
6. Cuando el backfill esté completo y los permisos estén verificados, habilitar `ANALYTICS_COLD_ENABLED=true` en el entorno de la aplicación y comprobar paridad y latencias con `npm run analytics:verify`.

El código de aplicación no crea ni modifica tablas. Si `ANALYTICS_COLD_ENABLED` no está activa, conserva las consultas directas a las tablas fuente. Nunca configurar el rol de escritura del cron como `DATABASE_URL` de la aplicación.

## Ejemplo de cron

Con las variables disponibles en el entorno del servicio que ejecuta el proceso:

```cron
0 * * * * cd /ruta/al/proyecto && npm run analytics:refresh
```

Para limitar el trabajo por ejecución se pueden definir `ANALYTICS_BATCH_SIZE` (máximo 50 000) y `ANALYTICS_BATCHES_PER_SOURCE` (máximo 100). La ejecución usa advisory lock de PostgreSQL (`482901117`); si otra está activa, termina sin iniciar un segundo refresco.

## Arquitectura y límites de esta PoC

- **Corte por cursor + delta por PK:** Con `ANALYTICS_COLD_ENABLED=true`, las 18 gráficas y el resumen global consultan los agregados indexados de `analytics.*` (`id <= last_source_id`) y unen únicamente la cola viva no refrescada de `public.*` mediante escaneo por clave primaria (`id > last_source_id`), sin modificar índices ni tablas de `public`.
- **Embudo histórico exacto:** Las señales históricas del embudo se conservan por evento en `analytics.journey_signal` para evaluar correctamente el orden temporal y los filtros.
- **Privacidad y alcance en comentarios:** Los agregados fríos guardan únicamente `has_comment` y `comment_category`, nunca el texto. El listado paginado y la búsqueda textual en `comentarios` consultan solo los últimos 30 días registrados en `feedback`.
- **Sesiones mutables:** Las sesiones activas se vuelven a resumir en cada refresco si su `last_seen_at` cae dentro de las últimas dos horas, y en consulta se recalculan dinámicamente aquellas sesiones con actividad posterior al cursor.
- **Inserciones append-only:** La estrategia presupone inserciones append-only en las tablas de hechos. Correcciones o borrados históricos requieren reconstruir los agregados afectados.
- **Verificación P95:** `npm run analytics:verify` contrasta los cursores, verifica permisos de solo lectura de la app, comprueba la respuesta y paridad de las 18 gráficas y mide el P50/P95 con los datos reales tras el backfill.
