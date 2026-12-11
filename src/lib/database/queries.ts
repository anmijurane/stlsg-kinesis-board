import "server-only";
import { query } from "./index";
import { isColdAnalyticsEnabled } from "./analytics";
import type {
  ClubOption,
  GlobalMetrics,
  MetricDistribution,
  SessionFilterOptions,
  SessionSummary,
  SessionsPaginatedResult,
  DemographicFormData,
  EventRecord,
  PageViewWithEvents,
  FeedbackItem,
  SessionDetail,
} from "./types";

interface CountRow {
  count: string | number;
}

const coldSessionWatermarkCtes = `WITH wm AS MATERIALIZED (
  SELECT
    coalesce(max(last_source_id) FILTER (WHERE source_name='sessions'), 0) AS sessions_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='page_views'), 0) AS page_views_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='events'), 0) AS events_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='feedback'), 0) AS feedback_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='routine_feedback'), 0) AS routine_feedback_id
  FROM analytics.refresh_state
),
dirty_sessions AS MATERIALIZED (
  SELECT s.id AS session_id FROM public.sessions s, wm WHERE s.id > wm.sessions_id
  UNION
  SELECT p.session_id FROM public.page_views p, wm WHERE p.id > wm.page_views_id
  UNION
  SELECT e.session_id FROM public.events e, wm WHERE e.id > wm.events_id
  UNION
  SELECT f.session_id FROM public.feedback f, wm WHERE f.id > wm.feedback_id
  UNION
  SELECT rf.session_id FROM public.routine_feedback rf, wm WHERE rf.id > wm.routine_feedback_id
)`;

interface ColdGlobalPayload {
  totalSessions: number | string;
  totalPageViews: number | string;
  totalEvents: number | string;
  totalFeedback: number | string;
  routines: { routine: string; count: number | string }[] | null;
  routineLevels: { label: string; count: number | string }[] | null;
  topClubs: { id: string; name: string; city: string; count: number | string }[] | null;
  eventsDistribution: { label: string; count: number | string }[] | null;
  osDistribution: { label: string; count: number | string }[] | null;
  feedbackDistribution: { emoji: string; count: number | string }[] | null;
}

/**
 * Obtiene el listado de clubes para los selectores de filtrado.
 */
export async function getAvailableClubs(): Promise<ClubOption[]> {
  try {
    const res = await query<ClubOption>(
      "SELECT id, name, city FROM clubs ORDER BY name ASC"
    );
    return res.rows;
  } catch (err) {
    console.error("Error al obtener clubes:", (err as Error).message);
    return [];
  }
}

async function getColdGlobalMetrics(): Promise<GlobalMetrics> {
  const res = await query<{ payload: ColdGlobalPayload }>(`
    ${coldSessionWatermarkCtes}
    SELECT json_build_object(
      'totalSessions',
        coalesce((SELECT sum(sessions) FROM analytics.daily_overview), 0)
        + (SELECT count(*) FROM public.sessions, wm WHERE id > wm.sessions_id),
      'totalPageViews',
        coalesce((SELECT sum(page_views) FROM analytics.daily_overview), 0)
        + (SELECT count(*) FROM public.page_views, wm WHERE id > wm.page_views_id),
      'totalEvents',
        coalesce((SELECT sum(events) FROM analytics.daily_overview), 0)
        + (SELECT count(*) FROM public.events, wm WHERE id > wm.events_id),
      'totalFeedback',
        coalesce((SELECT sum(feedback) FROM analytics.daily_overview), 0)
        + (SELECT count(*) FROM public.feedback, wm WHERE id > wm.feedback_id),
      'routines', (
        SELECT json_agg(json_build_object('routine', routine, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT routine, sum(cnt)::bigint AS count FROM (
            SELECT routine, sum(view_count)::bigint AS cnt
            FROM analytics.page_view_session_hour
            WHERE routine IS NOT NULL
            GROUP BY routine
            UNION ALL
            SELECT p.routine::text, count(*)::bigint
            FROM public.page_views p, wm
            WHERE p.id > wm.page_views_id AND p.routine IS NOT NULL
            GROUP BY p.routine
          ) r GROUP BY routine
        ) agg
      ),
      'routineLevels', (
        SELECT json_agg(json_build_object('label', label, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT COALESCE(rl.label, 'Nivel ' || l.level_id) AS label, sum(l.cnt)::bigint AS count
          FROM (
            SELECT level_id, sum(view_count)::bigint AS cnt
            FROM analytics.page_view_session_hour
            WHERE level_id IS NOT NULL
            GROUP BY level_id
            UNION ALL
            SELECT p.level_id, count(*)::bigint
            FROM public.page_views p, wm
            WHERE p.id > wm.page_views_id AND p.level_id IS NOT NULL
            GROUP BY p.level_id
          ) l
          LEFT JOIN public.routine_levels rl ON rl.id = l.level_id
          GROUP BY rl.label, l.level_id
        ) agg
      ),
      'topClubs', (
        SELECT json_agg(json_build_object('id', id, 'name', name, 'city', city, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT c.id, c.name, c.city, sum(cs.cnt)::bigint AS count
          FROM (
            SELECT s.club_id, count(*)::bigint AS cnt
            FROM analytics.session_summary s
            WHERE s.club_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM dirty_sessions d WHERE d.session_id = s.session_id)
            GROUP BY s.club_id
            UNION ALL
            SELECT s.club_id, count(*)::bigint
            FROM public.sessions s
            JOIN dirty_sessions d ON d.session_id = s.id
            WHERE s.club_id IS NOT NULL
            GROUP BY s.club_id
          ) cs
          JOIN public.clubs c ON c.id = cs.club_id
          GROUP BY c.id, c.name, c.city
          ORDER BY count DESC
          LIMIT 8
        ) agg
      ),
      'eventsDistribution', (
        SELECT json_agg(json_build_object('label', label, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT label, sum(cnt)::bigint AS count FROM (
            SELECT event_type AS label, sum(event_count)::bigint AS cnt
            FROM analytics.event_session_hour
            GROUP BY event_type
            UNION ALL
            SELECT e.type::text AS label, count(*)::bigint
            FROM public.events e, wm
            WHERE e.id > wm.events_id
            GROUP BY e.type
          ) ev GROUP BY label
        ) agg
      ),
      'osDistribution', (
        SELECT json_agg(json_build_object('label', label, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT label, sum(cnt)::bigint AS count FROM (
            SELECT s.os AS label, count(*)::bigint AS cnt
            FROM analytics.session_summary s
            WHERE s.os IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM dirty_sessions d WHERE d.session_id = s.session_id)
            GROUP BY s.os
            UNION ALL
            SELECT s.user_agent_os AS label, count(*)::bigint
            FROM public.sessions s
            JOIN dirty_sessions d ON d.session_id = s.id
            WHERE s.user_agent_os IS NOT NULL
            GROUP BY s.user_agent_os
          ) o
          GROUP BY label
          ORDER BY count DESC
          LIMIT 6
        ) agg
      ),
      'feedbackDistribution', (
        SELECT json_agg(json_build_object('emoji', emoji, 'count', count) ORDER BY count DESC)
        FROM (
          SELECT emoji, sum(cnt)::bigint AS count FROM (
            SELECT emoji, sum(feedback_count)::bigint AS cnt
            FROM analytics.feedback_session_hour
            GROUP BY emoji
            UNION ALL
            SELECT f.emoji::text AS emoji, count(*)::bigint
            FROM public.feedback f, wm
            WHERE f.id > wm.feedback_id
            GROUP BY f.emoji
          ) fb GROUP BY emoji
        ) agg
      )
    ) AS payload
  `);

  const p = res.rows[0].payload;
  const totalSessions = Number(p.totalSessions || 0);
  const totalPageViews = Number(p.totalPageViews || 0);
  const totalEvents = Number(p.totalEvents || 0);
  const totalFeedback = Number(p.totalFeedback || 0);

  const feedbackRows = (p.feedbackDistribution || []).map((r) => ({
    emoji: r.emoji,
    count: Number(r.count),
    percentage: totalFeedback > 0 ? (Number(r.count) / totalFeedback) * 100 : 0,
  }));

  const happyFeedback = feedbackRows.find((f) => f.emoji === "happy")?.count || 0;
  const positiveFeedbackRatio =
    totalFeedback > 0 ? (happyFeedback / totalFeedback) * 100 : 0;

  const routines: MetricDistribution[] = (p.routines || []).map((r) => ({
    label: r.routine,
    count: Number(r.count),
    percentage: totalPageViews > 0 ? (Number(r.count) / totalPageViews) * 100 : 0,
  }));

  const routineLevels: MetricDistribution[] = (p.routineLevels || []).map((r) => ({
    label: r.label,
    count: Number(r.count),
  }));

  const topClubs = (p.topClubs || []).map((r) => ({
    id: r.id,
    label: r.name,
    city: r.city,
    count: Number(r.count),
  }));

  const eventsDistribution: MetricDistribution[] = (p.eventsDistribution || []).map((r) => ({
    label: r.label,
    count: Number(r.count),
    percentage: totalEvents > 0 ? (Number(r.count) / totalEvents) * 100 : 0,
  }));

  const osDistribution: MetricDistribution[] = (p.osDistribution || []).map((r) => ({
    label: r.label,
    count: Number(r.count),
  }));

  return {
    totalSessions,
    totalPageViews,
    totalEvents,
    totalFeedback,
    positiveFeedbackRatio,
    routines,
    routineLevels,
    topClubs,
    eventsDistribution,
    osDistribution,
    feedbackDistribution: feedbackRows,
  };
}

/**
 * Obtiene métricas agregadas globales para los indicadores y gráficos del dashboard.
 */
export async function getGlobalMetrics(): Promise<GlobalMetrics | null> {
  try {
    if (isColdAnalyticsEnabled()) {
      return await getColdGlobalMetrics();
    }

    const [
      sessionsRes,
      pageViewsRes,
      eventsRes,
      feedbackRes,
      routinesRes,
      levelsRes,
      clubsRes,
      eventsDistRes,
      osDistRes,
      feedbackDistRes,
    ] = await Promise.all([
      query<CountRow>("SELECT count(*)::int AS count FROM sessions"),
      query<CountRow>("SELECT count(*)::int AS count FROM page_views"),
      query<CountRow>("SELECT count(*)::int AS count FROM events"),
      query<CountRow>("SELECT count(*)::int AS count FROM feedback"),
      query<{ routine: string; count: string | number }>(
        `SELECT routine, count(*)::int AS count
         FROM page_views
         WHERE routine IS NOT NULL
         GROUP BY routine
         ORDER BY count DESC`
      ),
      query<{ label: string; count: string | number }>(
        `SELECT COALESCE(rl.label, 'Nivel ' || pv.level_id) AS label, count(*)::int AS count
         FROM page_views pv
         LEFT JOIN routine_levels rl ON rl.id = pv.level_id
         WHERE pv.level_id IS NOT NULL
         GROUP BY rl.label, pv.level_id
         ORDER BY count DESC`
      ),
      query<{ id: string; name: string; city: string; count: string | number }>(
        `SELECT c.id, c.name, c.city, count(s.id)::int AS count
         FROM clubs c
         JOIN sessions s ON s.club_id = c.id
         GROUP BY c.id, c.name, c.city
         ORDER BY count DESC
         LIMIT 8`
      ),
      query<{ label: string; count: string | number }>(
        `SELECT type::text AS label, count(*)::int AS count
         FROM events
         GROUP BY type
         ORDER BY count DESC`
      ),
      query<{ label: string; count: string | number }>(
        `SELECT COALESCE(user_agent_os, 'Desconocido') AS label, count(*)::int AS count
         FROM sessions
         WHERE user_agent_os IS NOT NULL
         GROUP BY user_agent_os
         ORDER BY count DESC
         LIMIT 6`
      ),
      query<{ emoji: string; count: string | number }>(
        `SELECT emoji::text AS emoji, count(*)::int AS count
         FROM feedback
         GROUP BY emoji
         ORDER BY count DESC`
      ),
    ]);

    const totalSessions = Number(sessionsRes.rows[0]?.count || 0);
    const totalPageViews = Number(pageViewsRes.rows[0]?.count || 0);
    const totalEvents = Number(eventsRes.rows[0]?.count || 0);
    const totalFeedback = Number(feedbackRes.rows[0]?.count || 0);

    const feedbackRows = feedbackDistRes.rows.map((r) => ({
      emoji: r.emoji,
      count: Number(r.count),
      percentage: totalFeedback > 0 ? (Number(r.count) / totalFeedback) * 100 : 0,
    }));

    const happyFeedback = feedbackRows.find((f) => f.emoji === "happy")?.count || 0;
    const positiveFeedbackRatio =
      totalFeedback > 0 ? (happyFeedback / totalFeedback) * 100 : 0;

    const routines: MetricDistribution[] = routinesRes.rows.map((r) => ({
      label: r.routine,
      count: Number(r.count),
      percentage: totalPageViews > 0 ? (Number(r.count) / totalPageViews) * 100 : 0,
    }));

    const routineLevels: MetricDistribution[] = levelsRes.rows.map((r) => ({
      label: r.label,
      count: Number(r.count),
    }));

    const topClubs = clubsRes.rows.map((r) => ({
      id: r.id,
      label: r.name,
      city: r.city,
      count: Number(r.count),
    }));

    const eventsDistribution: MetricDistribution[] = eventsDistRes.rows.map((r) => ({
      label: r.label,
      count: Number(r.count),
      percentage: totalEvents > 0 ? (Number(r.count) / totalEvents) * 100 : 0,
    }));

    const osDistribution: MetricDistribution[] = osDistRes.rows.map((r) => ({
      label: r.label,
      count: Number(r.count),
    }));

    return {
      totalSessions,
      totalPageViews,
      totalEvents,
      totalFeedback,
      positiveFeedbackRatio,
      routines,
      routineLevels,
      topClubs,
      eventsDistribution,
      osDistribution,
      feedbackDistribution: feedbackRows,
    };
  } catch (err) {
    console.error("Error al calcular métricas globales:", (err as Error).message);
    return null;
  }
}

/**
 * Consulta paginada y filtrada de sesiones anónimas.
 */
export async function getFilteredSessions(
  options: SessionFilterOptions
): Promise<SessionsPaginatedResult> {
  const {
    clubId,
    routine,
    hasDemographicForm,
    dateFrom,
    dateTo,
    search,
    page = 1,
    pageSize = 20,
  } = options;

  const cold = isColdAnalyticsEnabled();
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (clubId && clubId.trim()) {
    values.push(clubId.trim());
    conditions.push(`s.club_id = $${values.length}`);
  }

  if (hasDemographicForm) {
    conditions.push(
      `EXISTS (SELECT 1 FROM demographic_forms df WHERE df.session_id = s.id)`
    );
  }

  if (routine && routine.trim()) {
    values.push(routine.trim());
    const idx = values.length;
    conditions.push(
      cold
        ? `(EXISTS (SELECT 1 FROM analytics.page_view_session_hour pv WHERE pv.session_id = s.id AND pv.routine = $${idx})
            OR EXISTS (SELECT 1 FROM public.page_views pv, wm WHERE pv.id > wm.page_views_id AND pv.session_id = s.id AND pv.routine::text = $${idx}))`
        : `EXISTS (SELECT 1 FROM page_views pv WHERE pv.session_id = s.id AND pv.routine::text = $${idx})`
    );
  }

  if (dateFrom && dateFrom.trim()) {
    values.push(dateFrom.trim());
    conditions.push(`s.first_seen_at >= $${values.length}::timestamptz`);
  }

  if (dateTo && dateTo.trim()) {
    values.push(dateTo.trim());
    conditions.push(`s.first_seen_at <= $${values.length}::timestamptz`);
  }

  if (search && search.trim()) {
    const sTerm = search.trim();
    if (/^\d+$/.test(sTerm)) {
      values.push(Number(sTerm));
      conditions.push(`s.id = $${values.length}`);
    } else {
      values.push(`%${sTerm}%`);
      conditions.push(`s.session_ref::text ILIKE $${values.length}`);
    }
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  try {
    // 1. Total de registros que cumplen los filtros
    const countSql =
      cold && conditions.length === 0
        ? `${coldSessionWatermarkCtes}
           SELECT (
             coalesce((SELECT sum(sessions) FROM analytics.daily_overview), 0)
             + (SELECT count(*) FROM public.sessions, wm WHERE id > wm.sessions_id)
           )::int AS count`
        : `${cold ? coldSessionWatermarkCtes : ""}
           SELECT count(*)::int AS count FROM sessions s ${whereClause}`;
    const countRes = await query<CountRow>(countSql, values);
    const total = Number(countRes.rows[0]?.count || 0);

    const offset = Math.max(0, (page - 1) * pageSize);
    const limitValues = [...values];
    limitValues.push(pageSize);
    const limitIdx = limitValues.length;
    limitValues.push(offset);
    const offsetIdx = limitValues.length;

    // 2. Consulta de registros paginados
    const listSql = cold
      ? `
        ${coldSessionWatermarkCtes}
        SELECT
          s.id,
          s.session_ref AS "sessionRef",
          s.club_id AS "clubId",
          c.name AS "clubName",
          s.user_agent_device AS "device",
          s.user_agent_os AS "os",
          s.user_agent_browser AS "browser",
          s.first_seen_at::text AS "firstSeenAt",
          s.last_seen_at::text AS "lastSeenAt",
          EXISTS(SELECT 1 FROM demographic_forms df WHERE df.session_id = s.id) AS "hasDemographicForm",
          CASE
            WHEN ss.session_id IS NOT NULL THEN ss.last_general_feedback_at IS NOT NULL
            ELSE EXISTS(SELECT 1 FROM feedback f WHERE f.session_id = s.id)
          END AS "hasFeedback",
          CASE
            WHEN ss.session_id IS NOT NULL THEN ss.page_view_count::int
            ELSE (SELECT count(*)::int FROM page_views pv WHERE pv.session_id = s.id)
          END AS "pageViewsCount",
          CASE
            WHEN ss.session_id IS NOT NULL THEN ss.event_count::int
            ELSE (SELECT count(*)::int FROM events e WHERE e.session_id = s.id)
          END AS "eventsCount"
        FROM sessions s
        LEFT JOIN clubs c ON c.id = s.club_id
        LEFT JOIN analytics.session_summary ss
          ON ss.session_id = s.id
         AND NOT EXISTS (SELECT 1 FROM dirty_sessions d WHERE d.session_id = s.id)
        ${whereClause}
        ORDER BY s.first_seen_at DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `
      : `
        SELECT
          s.id,
          s.session_ref AS "sessionRef",
          s.club_id AS "clubId",
          c.name AS "clubName",
          s.user_agent_device AS "device",
          s.user_agent_os AS "os",
          s.user_agent_browser AS "browser",
          s.first_seen_at::text AS "firstSeenAt",
          s.last_seen_at::text AS "lastSeenAt",
          EXISTS(SELECT 1 FROM demographic_forms df WHERE df.session_id = s.id) AS "hasDemographicForm",
          EXISTS(SELECT 1 FROM feedback f WHERE f.session_id = s.id) AS "hasFeedback",
          (SELECT count(*)::int FROM page_views pv WHERE pv.session_id = s.id) AS "pageViewsCount",
          (SELECT count(*)::int FROM events e WHERE e.session_id = s.id) AS "eventsCount"
        FROM sessions s
        LEFT JOIN clubs c ON c.id = s.club_id
        ${whereClause}
        ORDER BY s.first_seen_at DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `;

    const listRes = await query<SessionSummary>(listSql, limitValues);

    const totalPages = Math.ceil(total / pageSize);

    return {
      sessions: listRes.rows,
      total,
      page,
      pageSize,
      totalPages,
    };
  } catch (err) {
    console.error("Error al obtener sesiones filtradas:", (err as Error).message);
    return {
      sessions: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
    };
  }
}

/**
 * Obtiene el detalle completo del recorrido (journey) de una sesión específica:
 * Datos de sesión, formulario demográfico, páginas visitadas y eventos vinculados a cada vista.
 */
export async function getSessionDetail(sessionId: number): Promise<SessionDetail | null> {
  try {
    const sessionRes = await query<SessionSummary>(
      `SELECT
        s.id,
        s.session_ref AS "sessionRef",
        s.club_id AS "clubId",
        c.name AS "clubName",
        s.user_agent_device AS "device",
        s.user_agent_os AS "os",
        s.user_agent_browser AS "browser",
        s.first_seen_at::text AS "firstSeenAt",
        s.last_seen_at::text AS "lastSeenAt",
        EXISTS(SELECT 1 FROM demographic_forms df WHERE df.session_id = s.id) AS "hasDemographicForm",
        EXISTS(SELECT 1 FROM feedback f WHERE f.session_id = s.id) AS "hasFeedback",
        (SELECT count(*)::int FROM page_views pv WHERE pv.session_id = s.id) AS "pageViewsCount",
        (SELECT count(*)::int FROM events e WHERE e.session_id = s.id) AS "eventsCount"
      FROM sessions s
      LEFT JOIN clubs c ON c.id = s.club_id
      WHERE s.id = $1`,
      [sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return null;
    }

    const session = sessionRes.rows[0];

    // Formulario demográfico
    const demoRes = await query<DemographicFormData>(
      `SELECT
        id,
        gender::text AS gender,
        age_range::text AS "ageRange",
        membership::text AS membership,
        contact_email AS "contactEmail",
        contact_phone AS "contactPhone",
        created_at::text AS "createdAt"
      FROM demographic_forms
      WHERE session_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
      [sessionId]
    );

    // Páginas visitadas
    const pageViewsRes = await query<{
      id: number;
      pagePath: string;
      queryString: string | null;
      routine: string | null;
      levelId: number | null;
      levelLabel: string | null;
      visitedAt: string;
    }>(
      `SELECT
        pv.id,
        pv.page_path AS "pagePath",
        pv.query_string AS "queryString",
        pv.routine::text AS "routine",
        pv.level_id AS "levelId",
        rl.label AS "levelLabel",
        pv.visited_at::text AS "visitedAt"
      FROM page_views pv
      LEFT JOIN routine_levels rl ON rl.id = pv.level_id
      WHERE pv.session_id = $1
      ORDER BY pv.visited_at ASC, pv.id ASC`,
      [sessionId]
    );

    // Eventos de la sesión
    const eventsRes = await query<EventRecord>(
      `SELECT
        e.id,
        e.page_view_id AS "pageViewId",
        e.type::text AS "type",
        e.exercise_id AS "exerciseId",
        e.exercise_name AS "exerciseName",
        e.routine::text AS "routine",
        e.level_id AS "levelId",
        e.day_routine AS "dayRoutine",
        e.created_at::text AS "createdAt"
      FROM events e
      WHERE e.session_id = $1
      ORDER BY e.created_at ASC, e.id ASC`,
      [sessionId]
    );

    // Feedback dejado en la sesión
    const feedbackRes = await query<FeedbackItem>(
      `SELECT
        f.id,
        f.emoji::text AS "emoji",
        f.exercise_id AS "exerciseId",
        e.name AS "exerciseName",
        f.comment AS "comment",
        f.created_at::text AS "createdAt"
      FROM feedback f
      LEFT JOIN exercises e ON e.id = f.exercise_id
      WHERE f.session_id = $1
      ORDER BY f.created_at ASC`,
      [sessionId]
    );

    // Asociar eventos anidados a cada page_view
    const eventsByPageViewId = new Map<number, EventRecord[]>();
    const unattachedEvents: EventRecord[] = [];

    for (const ev of eventsRes.rows) {
      if (ev.pageViewId) {
        const list = eventsByPageViewId.get(ev.pageViewId) || [];
        list.push(ev);
        eventsByPageViewId.set(ev.pageViewId, list);
      } else {
        unattachedEvents.push(ev);
      }
    }

    const pageViews: PageViewWithEvents[] = pageViewsRes.rows.map((pv) => ({
      ...pv,
      events: eventsByPageViewId.get(pv.id) || [],
    }));

    return {
      session,
      demographicForm: demoRes.rows[0] || null,
      pageViews,
      unattachedEvents,
      feedbacks: feedbackRes.rows,
    };
  } catch (err) {
    console.error("Error al obtener detalle de sesión:", (err as Error).message);
    return null;
  }
}
