import { loadEnvConfig } from "@next/env";
import { Pool, type PoolClient } from "pg";

loadEnvConfig(process.cwd(), true);

type Source = "sessions" | "page_views" | "events" | "feedback" | "routine_feedback";
type BatchResult = { ids: string[]; sessionIds: string[] };

const isBackfill = process.argv.includes("--backfill");
const triggerName = isBackfill ? "manual" : "cron";

const connectionString = process.env.ANALYTICS_REFRESH_DATABASE_URL;
if (!connectionString?.trim()) {
  throw new Error(
    "Falta configurar ANALYTICS_REFRESH_DATABASE_URL para el proceso de refresco (consulta scripts/db/analytics-poc.md)."
  );
}

const pool = new Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 10_000,
  statement_timeout: 60_000,
  query_timeout: 65_000,
  application_name: "sitelseg-analytics-refresh",
});

function positiveInteger(value: string | undefined, fallback: number, maximum: number) {
  const parsed = Number(value ?? fallback);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

const batchSize = positiveInteger(
  process.env.ANALYTICS_BATCH_SIZE,
  isBackfill ? 50_000 : 20_000,
  50_000
);
const batchLimit = positiveInteger(process.env.ANALYTICS_BATCHES_PER_SOURCE, 1, 100);
const sources: Source[] = ["sessions", "page_views", "events", "feedback", "routine_feedback"];
const tz = "America/Mexico_City";

async function getCursor(client: PoolClient, source: Source) {
  const result = await client.query<{ last_source_id: string }>(
    "SELECT last_source_id FROM analytics.refresh_state WHERE source_name=$1",
    [source]
  );
  return result.rows[0]?.last_source_id ?? "0";
}

async function getMaxSourceId(client: PoolClient, source: Source) {
  const result = await client.query<{ max_id: string }>(
    `SELECT coalesce(max(id), 0)::text AS max_id FROM public.${source}`
  );
  return result.rows[0]?.max_id ?? "0";
}

async function readBatch(client: PoolClient, source: Source, cursor: string): Promise<BatchResult> {
  const result = await client.query<{ id: string; session_id: string }>(
    `SELECT id, ${source === "sessions" ? "id" : "session_id"} AS session_id
     FROM public.${source} WHERE id > $1 ORDER BY id LIMIT $2`,
    [cursor, batchSize]
  );
  return {
    ids: result.rows.map((row) => row.id),
    sessionIds: [...new Set(result.rows.map((row) => row.session_id))],
  };
}

async function applyBatch(client: PoolClient, source: Source, ids: string[]) {
  if (ids.length === 0) return;
  if (source === "sessions") {
    await client.query(
      `INSERT INTO analytics.daily_overview (activity_date, sessions)
       SELECT (first_seen_at AT TIME ZONE $2)::date, count(*)
       FROM public.sessions WHERE id=ANY($1::bigint[])
       GROUP BY 1
       ON CONFLICT (activity_date) DO UPDATE
       SET sessions=analytics.daily_overview.sessions+EXCLUDED.sessions, refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.observed_dimension (source_name, dimension, value)
       SELECT DISTINCT 'sessions', 'system', user_agent_os FROM public.sessions
       WHERE id=ANY($1::bigint[]) AND user_agent_os IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [ids]
    );
    return;
  }

  if (source === "page_views") {
    await client.query(
      `WITH rows AS (
         SELECT p.session_id, p.level_id,
                date_trunc('hour', p.visited_at AT TIME ZONE $2) hour_local,
                p.routine::text routine_text, p.page_path LIKE '/routine/%' is_routine_page
         FROM public.page_views p WHERE p.id=ANY($1::bigint[])
       ), grouped AS (
         SELECT hour_local, session_id, routine_text routine, level_id, is_routine_page,
                count(*)::bigint view_count
         FROM rows GROUP BY hour_local, session_id, routine_text, level_id, is_routine_page
       )
       INSERT INTO analytics.page_view_session_hour
           (hour_local, session_id, routine, level_id, is_routine_page, view_count)
       SELECT * FROM grouped
       ON CONFLICT (hour_local, session_id, routine, level_id, is_routine_page)
       DO UPDATE SET view_count=analytics.page_view_session_hour.view_count+EXCLUDED.view_count,
                     refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.daily_overview (activity_date, page_views)
       SELECT (visited_at AT TIME ZONE $2)::date, count(*) FROM public.page_views
       WHERE id=ANY($1::bigint[]) GROUP BY 1
       ON CONFLICT (activity_date) DO UPDATE
       SET page_views=analytics.daily_overview.page_views+EXCLUDED.page_views, refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.observed_dimension (source_name, dimension, value)
       SELECT DISTINCT 'page_views', 'routine', routine::text
       FROM public.page_views WHERE id=ANY($1::bigint[]) AND routine IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [ids]
    );
    return;
  }

  if (source === "events") {
    await client.query(
      `WITH rows AS (
         SELECT e.session_id, e.level_id, e.day_routine, e.exercise_id,
                date_trunc('hour', e.created_at AT TIME ZONE $2) hour_local,
                e.type::text event_type, e.routine::text routine_text,
                coalesce(x.name, e.exercise_name, 'Sin ejercicio') resolved_exercise_name,
                x.muscle_group, x.zone
         FROM public.events e LEFT JOIN public.exercises x ON x.id=e.exercise_id
         WHERE e.id=ANY($1::bigint[])
       ), grouped AS (
         SELECT hour_local, session_id, event_type, routine_text routine, level_id,
                day_routine, exercise_id, resolved_exercise_name exercise_name, muscle_group, zone,
                count(*)::bigint event_count
         FROM rows GROUP BY hour_local, session_id, event_type, routine_text, level_id,
                          day_routine, exercise_id, resolved_exercise_name, muscle_group, zone
       )
       INSERT INTO analytics.event_session_hour
           (hour_local, session_id, event_type, routine, level_id, day_routine,
            exercise_id, exercise_name, muscle_group, zone, event_count)
       SELECT * FROM grouped
       ON CONFLICT (hour_local, session_id, event_type, routine, level_id,
                    day_routine, exercise_id, exercise_name, muscle_group, zone)
       DO UPDATE SET event_count=analytics.event_session_hour.event_count+EXCLUDED.event_count,
                     refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.daily_overview (activity_date, events)
       SELECT (created_at AT TIME ZONE $2)::date, count(*) FROM public.events
       WHERE id=ANY($1::bigint[]) GROUP BY 1
       ON CONFLICT (activity_date) DO UPDATE
       SET events=analytics.daily_overview.events+EXCLUDED.events, refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.observed_dimension (source_name, dimension, value)
       SELECT DISTINCT 'events', d.dimension, d.value
       FROM public.events e
       CROSS JOIN LATERAL (VALUES ('event', e.type::text), ('day', e.day_routine::text)) d(dimension, value)
       WHERE e.id=ANY($1::bigint[]) AND d.value IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [ids]
    );
    await client.query(
      `INSERT INTO analytics.journey_signal
           (source_name, source_id, session_id, signal_at, signal_type, routine, level_id)
       SELECT 'events', id, session_id, created_at, type::text, routine::text, level_id
       FROM public.events WHERE id=ANY($1::bigint[])
         AND type::text IN ('routine_view', 'exercise_view')
       ON CONFLICT DO NOTHING`,
      [ids]
    );
    return;
  }

  if (source === "feedback") {
    await client.query(
      `WITH rows AS (
         SELECT id, session_id, emoji::text emoji, created_at,
                (created_at AT TIME ZONE $2)::date activity_date,
                date_trunc('hour', created_at AT TIME ZONE $2) hour_local,
                nullif(trim(comment), '') IS NOT NULL has_comment,
                CASE
                  WHEN comment ~* 'error|falla|no carga|no funciona|no abre|no reproduce|pantalla|conexi[oó]n|se traba|bug|video' THEN 'technical'
                  WHEN comment ~* 'c[oó]mo|t[eé]cnica|postura|ejecut|no entiendo|explic|duda|instrucci|movimiento' THEN 'execution'
                  WHEN comment ~* 'sugier|suger|podr[ií]an|deber[ií]an|agregar|a[ñn]adir|mejorar|me gustar[ií]a|propongo' THEN 'suggestion'
                  WHEN nullif(trim(comment), '') IS NOT NULL THEN 'other'
                  ELSE NULL
                END comment_category
         FROM public.feedback WHERE id=ANY($1::bigint[])
       ), grouped AS (
         SELECT hour_local, session_id, emoji, has_comment, comment_category,
                count(*)::bigint feedback_count
         FROM rows GROUP BY hour_local, session_id, emoji, has_comment, comment_category
       )
       INSERT INTO analytics.feedback_session_hour
           (hour_local, session_id, emoji, has_comment, comment_category, feedback_count)
       SELECT * FROM grouped
       ON CONFLICT (hour_local, session_id, emoji, has_comment, comment_category)
       DO UPDATE SET feedback_count=analytics.feedback_session_hour.feedback_count+EXCLUDED.feedback_count,
                     refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.daily_overview
           (activity_date, feedback, happy_feedback, valid_feedback, commented_feedback)
       SELECT (created_at AT TIME ZONE $2)::date, count(*),
              count(*) FILTER (WHERE emoji::text='happy'),
              count(*) FILTER (WHERE emoji::text IN ('happy','neutral','sad')),
              count(*) FILTER (WHERE nullif(trim(comment), '') IS NOT NULL)
       FROM public.feedback WHERE id=ANY($1::bigint[]) GROUP BY 1
       ON CONFLICT (activity_date) DO UPDATE SET
         feedback=analytics.daily_overview.feedback+EXCLUDED.feedback,
         happy_feedback=analytics.daily_overview.happy_feedback+EXCLUDED.happy_feedback,
         valid_feedback=analytics.daily_overview.valid_feedback+EXCLUDED.valid_feedback,
         commented_feedback=analytics.daily_overview.commented_feedback+EXCLUDED.commented_feedback,
         refreshed_at=now()`,
      [ids, tz]
    );
    await client.query(
      `INSERT INTO analytics.journey_signal
           (source_name, source_id, session_id, signal_at, signal_type)
       SELECT 'feedback', id, session_id, created_at, 'general_feedback'
       FROM public.feedback WHERE id=ANY($1::bigint[])
       ON CONFLICT DO NOTHING`,
      [ids]
    );
    return;
  }

  await client.query(
    `WITH rows AS (
       SELECT f.session_id, f.level_id, f.day_routine, f.exercise_id,
              date_trunc('hour', f.created_at AT TIME ZONE $2) hour_local,
              f.type::text feedback_type, f.value::text feedback_value, f.routine::text routine_text
       FROM public.routine_feedback f WHERE f.id=ANY($1::bigint[])
     ), grouped AS (
       SELECT hour_local, session_id, feedback_type, feedback_value value, routine_text routine,
              level_id, day_routine, exercise_id, count(*)::bigint feedback_count
       FROM rows GROUP BY hour_local, session_id, feedback_type, feedback_value, routine_text,
                         level_id, day_routine, exercise_id
     )
     INSERT INTO analytics.routine_feedback_session_hour
         (hour_local, session_id, feedback_type, value, routine, level_id,
          day_routine, exercise_id, feedback_count)
     SELECT * FROM grouped
     ON CONFLICT (hour_local, session_id, feedback_type, value, routine,
                  level_id, day_routine, exercise_id)
     DO UPDATE SET feedback_count=analytics.routine_feedback_session_hour.feedback_count+EXCLUDED.feedback_count,
                   refreshed_at=now()`,
    [ids, tz]
  );
  await client.query(
    `INSERT INTO analytics.daily_overview (activity_date, routine_feedback)
     SELECT (created_at AT TIME ZONE $2)::date, count(*) FROM public.routine_feedback
     WHERE id=ANY($1::bigint[]) GROUP BY 1
     ON CONFLICT (activity_date) DO UPDATE
     SET routine_feedback=analytics.daily_overview.routine_feedback+EXCLUDED.routine_feedback,
         refreshed_at=now()`,
    [ids, tz]
  );
  await client.query(
    `INSERT INTO analytics.journey_signal
         (source_name, source_id, session_id, signal_at, signal_type, routine, level_id)
     SELECT 'routine_feedback', id, session_id, created_at,
            CASE type::text WHEN 'feedback_routine' THEN 'routine_feedback'
                            ELSE 'exercise_feedback' END,
            routine::text, level_id
     FROM public.routine_feedback WHERE id=ANY($1::bigint[])
     ON CONFLICT DO NOTHING`,
    [ids]
  );
}

async function refreshSessionSummaries(client: PoolClient, sessionIds: string[]) {
  const uniqueIds = [...new Set(sessionIds)];
  if (!uniqueIds.length) return;
  await client.query(
    `WITH target_sessions AS (
       SELECT unnest($1::bigint[]) AS session_id
     ),
     pv_stats AS (
       SELECT p.session_id, count(*)::bigint AS page_view_count
       FROM public.page_views p
       JOIN target_sessions t ON t.session_id = p.session_id
       GROUP BY p.session_id
     ),
     ev_stats AS (
       SELECT e.session_id, count(*)::bigint AS event_count
       FROM public.events e
       JOIN target_sessions t ON t.session_id = e.session_id
       GROUP BY e.session_id
     ),
     fb_stats AS (
       SELECT f.session_id, max(f.created_at) AS last_general_feedback_at
       FROM public.feedback f
       WHERE f.session_id = ANY($1::bigint[])
       GROUP BY f.session_id
     )
     INSERT INTO analytics.session_summary (
       session_id, session_date, first_seen_at, last_seen_at, club_id, city, os,
       browser, device, duration_seconds, page_view_count, event_count, bounce,
       last_event_at, last_event_id, last_event_type,
       last_exercise_at, last_exercise_id, last_exercise_name,
       last_general_feedback_at, refreshed_at
     )
     SELECT s.id, (s.first_seen_at AT TIME ZONE $2)::date, s.first_seen_at, s.last_seen_at,
            s.club_id, c.city, s.user_agent_os, s.user_agent_browser, s.user_agent_device,
            extract(epoch FROM s.last_seen_at - s.first_seen_at),
            coalesce(pv_stats.page_view_count, 0),
            coalesce(ev_stats.event_count, 0),
            coalesce(pv_stats.page_view_count, 0) = 1 OR coalesce(ev_stats.event_count, 0) = 0,
            last_event.created_at, last_event.id, last_event.type::text,
            last_exercise.created_at, last_exercise.exercise_id,
            coalesce(exercise.name, last_exercise.exercise_name, 'Sin ejercicio'),
            fb_stats.last_general_feedback_at, now()
     FROM public.sessions s
     JOIN target_sessions t ON t.session_id = s.id
     LEFT JOIN public.clubs c ON c.id = s.club_id
     LEFT JOIN pv_stats ON pv_stats.session_id = s.id
     LEFT JOIN ev_stats ON ev_stats.session_id = s.id
     LEFT JOIN fb_stats ON fb_stats.session_id = s.id
     LEFT JOIN LATERAL (
       SELECT e.id, e.created_at, e.type FROM public.events e
       WHERE e.session_id = s.id ORDER BY e.created_at DESC, e.id DESC LIMIT 1
     ) last_event ON true
     LEFT JOIN LATERAL (
       SELECT e.id, e.created_at, e.exercise_id, e.exercise_name FROM public.events e
       WHERE e.session_id = s.id AND e.exercise_id IS NOT NULL
       ORDER BY e.created_at DESC, e.id DESC LIMIT 1
     ) last_exercise ON true
     LEFT JOIN public.exercises exercise ON exercise.id = last_exercise.exercise_id
     ON CONFLICT (session_id) DO UPDATE SET
       session_date = EXCLUDED.session_date, first_seen_at = EXCLUDED.first_seen_at,
       last_seen_at = EXCLUDED.last_seen_at, club_id = EXCLUDED.club_id, city = EXCLUDED.city,
       os = EXCLUDED.os, browser = EXCLUDED.browser, device = EXCLUDED.device,
       duration_seconds = EXCLUDED.duration_seconds, page_view_count = EXCLUDED.page_view_count,
       event_count = EXCLUDED.event_count, bounce = EXCLUDED.bounce,
       last_event_at = EXCLUDED.last_event_at, last_event_id = EXCLUDED.last_event_id,
       last_event_type = EXCLUDED.last_event_type, last_exercise_at = EXCLUDED.last_exercise_at,
       last_exercise_id = EXCLUDED.last_exercise_id, last_exercise_name = EXCLUDED.last_exercise_name,
       last_general_feedback_at = EXCLUDED.last_general_feedback_at, refreshed_at = now()`,
    [uniqueIds, tz]
  );
}

async function run() {
  const client = await pool.connect();
  let runId: string | undefined;
  try {
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(482901117) locked"
    );
    if (!lock.rows[0]?.locked) {
      console.log("Otro proceso de refresco ya está en ejecución (advisory lock activo).");
      return;
    }
    await client
      .query(
        "INSERT INTO analytics.refresh_runs (trigger_name, status) VALUES ($1, 'running') RETURNING run_id",
        [triggerName]
      )
      .then((result) => {
        runId = result.rows[0].run_id;
      });
    const before: Record<string, string> = {};
    const after: Record<string, string> = {};
    let rowsProcessed = 0;
    let sessionsSummarizedUpTo = BigInt(0);

    for (const source of sources) {
      let cursor = await getCursor(client, source);
      const maxId = isBackfill ? await getMaxSourceId(client, source) : "0";
      before[source] = cursor;

      let batch = 0;
      while (isBackfill || batch < batchLimit) {
        batch += 1;
        await client.query("BEGIN");
        try {
          const rows = await readBatch(client, source, cursor);
          if (!rows.ids.length) {
            await client.query("COMMIT");
            break;
          }
          await applyBatch(client, source, rows.ids);

          const sessionsToRefresh =
            isBackfill && source !== "sessions"
              ? rows.sessionIds.filter((sid) => BigInt(sid) > sessionsSummarizedUpTo)
              : rows.sessionIds;
          await refreshSessionSummaries(client, sessionsToRefresh);

          const nextCursor = rows.ids.at(-1)!;
          await client.query(
            `INSERT INTO analytics.refresh_state (source_name, last_source_id, last_success_at)
             VALUES ($1, $2, now())
             ON CONFLICT (source_name) DO UPDATE SET last_source_id=EXCLUDED.last_source_id,
               last_success_at=now(), updated_at=now()`,
            [source, nextCursor]
          );
          await client.query("COMMIT");
          cursor = nextCursor;
          rowsProcessed += rows.ids.length;

          if (isBackfill) {
            const maxBig = BigInt(maxId);
            const curBig = BigInt(cursor);
            const pct =
              maxBig > BigInt(0)
                ? Math.min(100, Number((curBig * BigInt(10_000)) / maxBig) / 100).toFixed(1)
                : "100.0";
            console.log(
              `[backfill] ${source}: cursor ${cursor} / ${maxId} (${pct}%) · +${rows.ids.length} filas`
            );
            if (curBig >= maxBig) break;
          }
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }

      if (source === "sessions") {
        sessionsSummarizedUpTo = BigInt(cursor);
      }
      after[source] = cursor;
    }

    // Re-read recently active sessions because last_seen_at is mutable and has no source cursor.
    const active = await client.query<{ id: string }>(
      "SELECT id FROM public.sessions WHERE last_seen_at >= now() - interval '2 hours'"
    );
    await client.query("BEGIN");
    try {
      await refreshSessionSummaries(
        client,
        active.rows.map((row) => row.id)
      );
      await client.query(
        `INSERT INTO analytics.observed_dimension (source_name, dimension, value)
         SELECT DISTINCT 'sessions', 'system', user_agent_os FROM public.sessions
         WHERE user_agent_os IS NOT NULL AND last_seen_at >= now() - interval '2 hours'
         ON CONFLICT DO NOTHING`
      );
      await client.query(
        `UPDATE analytics.refresh_runs SET status='succeeded', finished_at=now(),
         watermark_before=$2::jsonb, watermark_after=$3::jsonb, rows_processed=$4
         WHERE run_id=$1`,
        [runId, JSON.stringify(before), JSON.stringify(after), rowsProcessed]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    if (isBackfill && rowsProcessed > 0) {
      await client
        .query(
          `ANALYZE
             analytics.session_summary,
             analytics.page_view_session_hour,
             analytics.event_session_hour,
             analytics.feedback_session_hour,
             analytics.routine_feedback_session_hour,
             analytics.journey_signal,
             analytics.daily_overview,
             analytics.observed_dimension,
             analytics.refresh_state`
        )
        .catch(() => undefined);
    }

    console.log(`[${triggerName}] Refresco completado: ${rowsProcessed} filas procesadas.`);
  } catch (error) {
    if (runId) {
      const sqlstate =
        typeof error === "object" && error && "code" in error
          ? String((error as { code: unknown }).code).slice(0, 5)
          : null;
      await client
        .query(
          `UPDATE analytics.refresh_runs SET status='failed', finished_at=now(),
           sqlstate=$2, error_category='refresh_failed' WHERE run_id=$1`,
          [runId, sqlstate]
        )
        .catch(() => undefined);
    }
    throw new Error(
      "Falló el refresco de analítica. Revisa el estado de la ejecución y la disponibilidad de la base."
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock(482901117)").catch(() => undefined);
    client.release();
    await pool.end();
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Falló el refresco de analítica.");
  process.exitCode = 1;
});
