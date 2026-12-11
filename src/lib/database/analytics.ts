import "server-only";
import { query } from "./index";
import { cache } from "react";
import {
  getChart,
  labelFor,
  sourceFor,
  type Metadata,
  type Filters,
  type ChartResult,
  type Datum,
} from "../analytics/registry";
import { hotCommentStartDate, validateFilters } from "../analytics/filters";

const CACHE_MS = 300_000;
type CacheEntry<T> = { value: T; expires: number };
interface AnalyticsState {
  metadataByMode: Map<string, CacheEntry<Metadata>>;
  metadataRequests: Map<string, Promise<Metadata>>;
  charts: Map<string, CacheEntry<ChartResult>>;
  inFlight: Map<string, Promise<ChartResult>>;
  active: number;
  queue: (() => void)[];
}

const analyticsGlobal = globalThis as typeof globalThis & {
  sitelsegAnalytics?: AnalyticsState;
};

const state: AnalyticsState = (analyticsGlobal.sitelsegAnalytics ??= {
  metadataByMode: new Map(),
  metadataRequests: new Map(),
  charts: new Map(),
  inFlight: new Map(),
  active: 0,
  queue: [],
});

export function isColdAnalyticsEnabled(): boolean {
  return process.env.ANALYTICS_COLD_ENABLED === "true";
}

export function clearAnalyticsCache(): void {
  state.metadataByMode.clear();
  state.metadataRequests.clear();
  state.charts.clear();
}

export function primeAnalyticsMetadata(cold: boolean, metadata: Metadata): void {
  state.metadataByMode.set(cold ? "cold" : "raw", {
    value: metadata,
    expires: Date.now() + CACHE_MS,
  });
}

const rawMetadataSql = `SELECT json_build_object(
  'overview', json_build_object(
    'sessions',(SELECT count(*) FROM sessions),
    'pages',(SELECT count(*) FROM page_views),
    'events',(SELECT count(*) FROM events),
    'feedback',(SELECT count(*) FROM feedback),
    'satisfaction',(SELECT (100.0*count(*) FILTER(WHERE emoji::text='happy')/nullif(count(*) FILTER(WHERE emoji::text IN ('happy','neutral','sad')),0))::float8 FROM feedback)
  ),
  'dates', (SELECT json_object_agg(source, days) FROM (
    SELECT source, json_agg(date_value ORDER BY date_value) days FROM (
      SELECT DISTINCT 'sessions' source, (first_seen_at AT TIME ZONE 'America/Mexico_City')::date::text AS date_value FROM sessions
      UNION SELECT DISTINCT 'page_views', (visited_at AT TIME ZONE 'America/Mexico_City')::date::text FROM page_views
      UNION SELECT DISTINCT 'events', (created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM events
      UNION SELECT DISTINCT 'feedback', (created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM feedback
      UNION SELECT DISTINCT 'routine_feedback', (created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM routine_feedback
    ) d GROUP BY source) dates),
  'dimensions', json_build_object(
    'clubs', (SELECT json_agg(json_build_object('value',id,'label',name || ' · ' || coalesce(city,'Sin ciudad')) ORDER BY name) FROM clubs),
    'cities', (SELECT json_agg(json_build_object('value',city,'label',city) ORDER BY city) FROM (SELECT DISTINCT city FROM clubs WHERE city IS NOT NULL) c),
    'routines', (SELECT json_agg(json_build_object('value',routine,'label',routine)) FROM (SELECT DISTINCT routine::text routine FROM page_views WHERE routine IS NOT NULL) r),
    'levels', (SELECT json_agg(json_build_object('value',id::text,'label',label) ORDER BY id) FROM routine_levels),
    'days', (SELECT json_agg(json_build_object('value',day_routine::text,'label','Día ' || day_routine) ORDER BY day_routine) FROM (SELECT DISTINCT day_routine FROM events WHERE day_routine IS NOT NULL) d),
    'exercises', (SELECT json_agg(json_build_object('value',id,'label',name) ORDER BY name) FROM exercises),
    'muscles', (SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT muscle_group v FROM exercises WHERE muscle_group IS NOT NULL) d),
    'zones', (SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT zone v FROM exercises WHERE zone IS NOT NULL) d),
    'events', (SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT type::text v FROM events) d),
    'systems', (SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT user_agent_os v FROM sessions WHERE user_agent_os IS NOT NULL) d),
    'emojis', json_build_array(json_build_object('value','happy','label','Satisfecho'),json_build_object('value','neutral','label','Neutral'),json_build_object('value','sad','label','Insatisfecho')),
    'ratings', json_build_array(json_build_object('value','liked','label','Me gusta'),json_build_object('value','disliked','label','No me gusta')),
    'categories', json_build_array(json_build_object('value','technical','label','Problemas técnicos'),json_build_object('value','execution','label','Dudas de ejecución'),json_build_object('value','suggestion','label','Sugerencias'),json_build_object('value','other','label','Otros / sin clasificar'))
  )) metadata`;

const coldMetadataSql = `WITH wm AS MATERIALIZED (
  SELECT
    coalesce(max(last_source_id) FILTER (WHERE source_name='sessions'), 0) AS sessions_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='page_views'), 0) AS page_views_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='events'), 0) AS events_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='feedback'), 0) AS feedback_id,
    coalesce(max(last_source_id) FILTER (WHERE source_name='routine_feedback'), 0) AS routine_feedback_id
  FROM analytics.refresh_state
),
overview_totals AS (
  SELECT
    coalesce((SELECT sum(sessions) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FROM public.sessions, wm WHERE id > wm.sessions_id) AS sessions,
    coalesce((SELECT sum(page_views) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FROM public.page_views, wm WHERE id > wm.page_views_id) AS pages,
    coalesce((SELECT sum(events) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FROM public.events, wm WHERE id > wm.events_id) AS events,
    coalesce((SELECT sum(feedback) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FROM public.feedback, wm WHERE id > wm.feedback_id) AS feedback,
    coalesce((SELECT sum(happy_feedback) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FILTER (WHERE emoji::text='happy') FROM public.feedback, wm WHERE id > wm.feedback_id) AS happy_feedback,
    coalesce((SELECT sum(valid_feedback) FROM analytics.daily_overview), 0)
      + (SELECT count(*) FILTER (WHERE emoji::text IN ('happy','neutral','sad')) FROM public.feedback, wm WHERE id > wm.feedback_id) AS valid_feedback
),
dates AS (
  SELECT 'sessions' source, activity_date::text date_value FROM analytics.daily_overview WHERE sessions > 0
  UNION SELECT 'sessions', (s.first_seen_at AT TIME ZONE 'America/Mexico_City')::date::text FROM public.sessions s, wm WHERE s.id > wm.sessions_id
  UNION SELECT 'page_views', activity_date::text FROM analytics.daily_overview WHERE page_views > 0
  UNION SELECT 'page_views', (p.visited_at AT TIME ZONE 'America/Mexico_City')::date::text FROM public.page_views p, wm WHERE p.id > wm.page_views_id
  UNION SELECT 'events', activity_date::text FROM analytics.daily_overview WHERE events > 0
  UNION SELECT 'events', (e.created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM public.events e, wm WHERE e.id > wm.events_id
  UNION SELECT 'feedback', activity_date::text FROM analytics.daily_overview WHERE feedback > 0
  UNION SELECT 'feedback', (f.created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM public.feedback f, wm WHERE f.id > wm.feedback_id
  UNION SELECT 'routine_feedback', activity_date::text FROM analytics.daily_overview WHERE routine_feedback > 0
  UNION SELECT 'routine_feedback', (rf.created_at AT TIME ZONE 'America/Mexico_City')::date::text FROM public.routine_feedback rf, wm WHERE rf.id > wm.routine_feedback_id
)
SELECT json_build_object(
  'updatedAt', (SELECT max(finished_at)::text FROM analytics.refresh_runs WHERE status='succeeded'),
  'overview', (SELECT json_build_object(
    'sessions', sessions,
    'pages', pages,
    'events', events,
    'feedback', feedback,
    'satisfaction', (100.0 * happy_feedback / nullif(valid_feedback, 0))::float8
  ) FROM overview_totals),
  'dates', (SELECT json_object_agg(source, days) FROM (
    SELECT source, json_agg(date_value ORDER BY date_value) days
    FROM dates GROUP BY source
  ) d),
  'dimensions', json_build_object(
    'clubs',(SELECT json_agg(json_build_object('value',id,'label',name || ' · ' || coalesce(city,'Sin ciudad')) ORDER BY name) FROM clubs),
    'cities',(SELECT json_agg(json_build_object('value',city,'label',city) ORDER BY city) FROM (SELECT DISTINCT city FROM clubs WHERE city IS NOT NULL) c),
    'routines',(SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (
      SELECT value v FROM analytics.observed_dimension WHERE source_name='page_views' AND dimension='routine'
      UNION SELECT DISTINCT p.routine::text FROM public.page_views p, wm WHERE p.id > wm.page_views_id AND p.routine IS NOT NULL
    ) r),
    'levels',(SELECT json_agg(json_build_object('value',id::text,'label',label) ORDER BY id) FROM routine_levels),
    'days',(SELECT json_agg(json_build_object('value',v,'label','Día ' || v) ORDER BY v::int) FROM (
      SELECT value v FROM analytics.observed_dimension WHERE source_name='events' AND dimension='day'
      UNION SELECT DISTINCT e.day_routine::text FROM public.events e, wm WHERE e.id > wm.events_id AND e.day_routine IS NOT NULL
    ) d),
    'exercises',(SELECT json_agg(json_build_object('value',id,'label',name) ORDER BY name) FROM exercises),
    'muscles',(SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT muscle_group v FROM exercises WHERE muscle_group IS NOT NULL) d),
    'zones',(SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (SELECT DISTINCT zone v FROM exercises WHERE zone IS NOT NULL) d),
    'events',(SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (
      SELECT value v FROM analytics.observed_dimension WHERE source_name='events' AND dimension='event'
      UNION SELECT DISTINCT e.type::text FROM public.events e, wm WHERE e.id > wm.events_id
    ) d),
    'systems',(SELECT json_agg(json_build_object('value',v,'label',v) ORDER BY v) FROM (
      SELECT value v FROM analytics.observed_dimension WHERE source_name='sessions' AND dimension='system'
      UNION SELECT DISTINCT s.user_agent_os FROM public.sessions s, wm WHERE s.id > wm.sessions_id AND s.user_agent_os IS NOT NULL
    ) d),
    'emojis',json_build_array(json_build_object('value','happy','label','Satisfecho'),json_build_object('value','neutral','label','Neutral'),json_build_object('value','sad','label','Insatisfecho')),
    'ratings',json_build_array(json_build_object('value','liked','label','Me gusta'),json_build_object('value','disliked','label','No me gusta')),
    'categories',json_build_array(json_build_object('value','technical','label','Problemas técnicos'),json_build_object('value','execution','label','Dudas de ejecución'),json_build_object('value','suggestion','label','Sugerencias'),json_build_object('value','other','label','Otros / sin clasificar'))
  )) metadata`;

async function loadMetadata(cold: boolean): Promise<Metadata> {
  const result = await query<{ metadata: Metadata }>(cold ? coldMetadataSql : rawMetadataSql);
  const metadata = result.rows[0].metadata;
  metadata.dates ||= {};
  metadata.dates.traffic = [
    ...new Set([...(metadata.dates.sessions || []), ...(metadata.dates.page_views || [])]),
  ].sort();
  for (const [key, choices] of Object.entries(metadata.dimensions)) {
    metadata.dimensions[key] = (choices || []).map((choice) => ({
      ...choice,
      label: labelFor(choice.label),
    }));
  }
  return metadata;
}

async function sharedMetadata(): Promise<Metadata> {
  const cold = isColdAnalyticsEnabled();
  const modeKey = cold ? "cold" : "raw";
  const cached = state.metadataByMode.get(modeKey);
  if (cached && cached.expires > Date.now()) return cached.value;

  const existing = state.metadataRequests.get(modeKey);
  if (existing) return existing;

  const request = loadMetadata(cold).then((value) => {
    state.metadataByMode.set(modeKey, { value, expires: Date.now() + CACHE_MS });
    return value;
  });
  state.metadataRequests.set(modeKey, request);
  try {
    return await request;
  } finally {
    if (state.metadataRequests.get(modeKey) === request) {
      state.metadataRequests.delete(modeKey);
    }
  }
}

export const getAnalyticsMetadata = cache(sharedMetadata);

// All SQL fragments below are internal constants. Filter values occupy fixed placeholders.
const range = `ts >= ($1::date::timestamp AT TIME ZONE 'America/Mexico_City') AND ts < (($2::date + 1)::timestamp AT TIME ZONE 'America/Mexico_City')`;
const clubConditions = `($3::text[] IS NULL OR c.city = ANY($3)) AND ($4::text[] IS NULL OR s.club_id = ANY($4))`;
const summaryClubConditions = `($3::text[] IS NULL OR s.city = ANY($3)) AND ($4::text[] IS NULL OR s.club_id = ANY($4))`;
const dimensions = `($5::text IS NULL OR routine=$5) AND ($6::int IS NULL OR level_id=$6) AND ($7::int IS NULL OR day_routine=$7) AND ($8::text IS NULL OR exercise_id=$8) AND ($9::text IS NULL OR muscle_group=$9) AND ($10::text IS NULL OR zone=$10) AND ($11::text IS NULL OR event_type=$11) AND ($12::text IS NULL OR emoji=$12) AND ($16::text IS NULL OR os=$16) AND ($22::text IS NULL OR rating=$22)`;
const nullFields = `NULL::text routine,NULL::int level_id,NULL::int day_routine,NULL::text exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating`;
const dateRange = (ts: string) =>
  `${ts} >= ($1::date::timestamp AT TIME ZONE 'America/Mexico_City') AND ${ts} < (($2::date + 1)::timestamp AT TIME ZONE 'America/Mexico_City')`;

const rawSources = {
  sessions: `SELECT s.id,s.id session_id,s.first_seen_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,${nullFields},NULL::text exercise_name,NULL::text page_path,(extract(epoch FROM s.last_seen_at-s.first_seen_at)/60.0)::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category,NULL::bigint last_event_id,NULL::timestamptz last_event_at,NULL::text last_event_type,NULL::timestamptz last_exercise_at,NULL::text last_exercise_id,NULL::text last_exercise_name,false::boolean is_cold FROM public.sessions s LEFT JOIN public.clubs c ON c.id=s.club_id WHERE ${clubConditions} AND ${dateRange("s.first_seen_at")}`,
  page_views: `SELECT p.id,p.session_id,p.visited_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,p.routine::text routine,p.level_id,NULL::int day_routine,NULL::text exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating,NULL::text exercise_name,p.page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category FROM public.page_views p JOIN public.sessions s ON s.id=p.session_id LEFT JOIN public.clubs c ON c.id=s.club_id WHERE ${clubConditions} AND ${dateRange("p.visited_at")}`,
  events: `SELECT e.id,e.session_id,e.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,e.routine::text routine,e.level_id,e.day_routine,e.exercise_id,x.muscle_group,x.zone,e.type::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating,coalesce(x.name,e.exercise_name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,1::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category FROM public.events e JOIN public.sessions s ON s.id=e.session_id LEFT JOIN public.clubs c ON c.id=s.club_id LEFT JOIN public.exercises x ON x.id=e.exercise_id WHERE ${clubConditions} AND ${dateRange("e.created_at")}`,
  feedback: `SELECT f.id,f.session_id,f.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,NULL::text routine,NULL::int level_id,NULL::int day_routine,f.exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,f.emoji::text emoji,f.comment,NULL::text rating,NULL::text exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,nullif(trim(f.comment),'') IS NOT NULL has_comment,NULL::text stored_category FROM public.feedback f JOIN public.sessions s ON s.id=f.session_id LEFT JOIN public.clubs c ON c.id=s.club_id WHERE ${clubConditions} AND ${dateRange("f.created_at")}`,
  routine_feedback: `SELECT f.id,f.session_id,f.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,f.routine::text routine,f.level_id,f.day_routine,f.exercise_id,x.muscle_group,x.zone,f.type::text event_type,NULL::text emoji,NULL::text comment,f.value::text rating,coalesce(x.name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category FROM public.routine_feedback f JOIN public.sessions s ON s.id=f.session_id LEFT JOIN public.clubs c ON c.id=s.club_id LEFT JOIN public.exercises x ON x.id=f.exercise_id WHERE ${clubConditions} AND ${dateRange("f.created_at")}`,
};

const coldHybridSources: typeof rawSources = {
  sessions: `SELECT s.session_id id,s.session_id,s.first_seen_at ts,s.club_id,c.name club_name,s.city,s.os,${nullFields},NULL::text exercise_name,NULL::text page_path,(s.duration_seconds/60.0)::float8 duration,s.page_view_count pages,s.event_count events,1::bigint weight,false::boolean has_comment,NULL::text stored_category,s.last_event_id,s.last_event_at,s.last_event_type,s.last_exercise_at,s.last_exercise_id,s.last_exercise_name,true::boolean is_cold
    FROM analytics.session_summary s
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE s.session_date BETWEEN $1::date AND $2::date
      AND ${summaryClubConditions}
      AND NOT EXISTS (SELECT 1 FROM dirty_sessions d WHERE d.session_id=s.session_id)
    UNION ALL
    SELECT s.id,s.id session_id,s.first_seen_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,${nullFields},NULL::text exercise_name,NULL::text page_path,(extract(epoch FROM s.last_seen_at-s.first_seen_at)/60.0)::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category,NULL::bigint last_event_id,NULL::timestamptz last_event_at,NULL::text last_event_type,NULL::timestamptz last_exercise_at,NULL::text last_exercise_id,NULL::text last_exercise_name,false::boolean is_cold
    FROM public.sessions s
    JOIN dirty_sessions d ON d.session_id=s.id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE ${clubConditions} AND ${dateRange("s.first_seen_at")}`,

  page_views: `SELECT p.session_id id,p.session_id,p.hour_local AT TIME ZONE 'America/Mexico_City' ts,s.club_id,c.name club_name,s.city,s.os,p.routine,p.level_id,NULL::int day_routine,NULL::text exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating,NULL::text exercise_name,CASE WHEN p.is_routine_page THEN '/routine/' ELSE '' END page_path,NULL::float8 duration,0::bigint pages,0::bigint events,p.view_count weight,false::boolean has_comment,NULL::text stored_category
    FROM analytics.page_view_session_hour p
    JOIN analytics.session_summary s ON s.session_id=p.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE p.hour_local >= $1::date::timestamp AND p.hour_local < ($2::date + 1)::timestamp
      AND ${summaryClubConditions}
    UNION ALL
    SELECT p.id,p.session_id,p.visited_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,p.routine::text routine,p.level_id,NULL::int day_routine,NULL::text exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating,NULL::text exercise_name,p.page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category
    FROM public.page_views p
    CROSS JOIN wm
    JOIN public.sessions s ON s.id=p.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE p.id > wm.page_views_id AND ${clubConditions} AND ${dateRange("p.visited_at")}`,

  events: `SELECT e.session_id id,e.session_id,e.hour_local AT TIME ZONE 'America/Mexico_City' ts,s.club_id,c.name club_name,s.city,s.os,e.routine,e.level_id,e.day_routine,e.exercise_id,coalesce(x.muscle_group,e.muscle_group) muscle_group,coalesce(x.zone,e.zone) zone,e.event_type,NULL::text emoji,NULL::text comment,NULL::text rating,coalesce(x.name,e.exercise_name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,e.event_count weight,false::boolean has_comment,NULL::text stored_category
    FROM analytics.event_session_hour e
    JOIN analytics.session_summary s ON s.session_id=e.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    LEFT JOIN public.exercises x ON x.id=e.exercise_id
    WHERE e.hour_local >= $1::date::timestamp AND e.hour_local < ($2::date + 1)::timestamp
      AND ${summaryClubConditions}
    UNION ALL
    SELECT e.id,e.session_id,e.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,e.routine::text routine,e.level_id,e.day_routine,e.exercise_id,x.muscle_group,x.zone,e.type::text event_type,NULL::text emoji,NULL::text comment,NULL::text rating,coalesce(x.name,e.exercise_name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,1::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category
    FROM public.events e
    CROSS JOIN wm
    JOIN public.sessions s ON s.id=e.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    LEFT JOIN public.exercises x ON x.id=e.exercise_id
    WHERE e.id > wm.events_id AND ${clubConditions} AND ${dateRange("e.created_at")}`,

  feedback: `SELECT f.session_id id,f.session_id,f.hour_local AT TIME ZONE 'America/Mexico_City' ts,s.club_id,c.name club_name,s.city,s.os,NULL::text routine,NULL::int level_id,NULL::int day_routine,NULL::text exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,f.emoji,NULL::text comment,NULL::text rating,NULL::text exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,f.feedback_count weight,f.has_comment,f.comment_category stored_category
    FROM analytics.feedback_session_hour f
    JOIN analytics.session_summary s ON s.session_id=f.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE f.hour_local >= $1::date::timestamp AND f.hour_local < ($2::date + 1)::timestamp
      AND ${summaryClubConditions}
    UNION ALL
    SELECT f.id,f.session_id,f.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,NULL::text routine,NULL::int level_id,NULL::int day_routine,f.exercise_id,NULL::text muscle_group,NULL::text zone,NULL::text event_type,f.emoji::text emoji,f.comment,NULL::text rating,NULL::text exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,nullif(trim(f.comment),'') IS NOT NULL has_comment,NULL::text stored_category
    FROM public.feedback f
    CROSS JOIN wm
    JOIN public.sessions s ON s.id=f.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    WHERE f.id > wm.feedback_id AND ${clubConditions} AND ${dateRange("f.created_at")}`,

  routine_feedback: `SELECT f.session_id id,f.session_id,f.hour_local AT TIME ZONE 'America/Mexico_City' ts,s.club_id,c.name club_name,s.city,s.os,f.routine,f.level_id,f.day_routine,f.exercise_id,x.muscle_group,x.zone,f.feedback_type event_type,NULL::text emoji,NULL::text comment,f.value rating,coalesce(x.name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,f.feedback_count weight,false::boolean has_comment,NULL::text stored_category
    FROM analytics.routine_feedback_session_hour f
    JOIN analytics.session_summary s ON s.session_id=f.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    LEFT JOIN public.exercises x ON x.id=f.exercise_id
    WHERE f.hour_local >= $1::date::timestamp AND f.hour_local < ($2::date + 1)::timestamp
      AND ${summaryClubConditions}
    UNION ALL
    SELECT f.id,f.session_id,f.created_at ts,s.club_id,c.name club_name,c.city,s.user_agent_os os,f.routine::text routine,f.level_id,f.day_routine,f.exercise_id,x.muscle_group,x.zone,f.type::text event_type,NULL::text emoji,NULL::text comment,f.value::text rating,coalesce(x.name,'Sin ejercicio') exercise_name,NULL::text page_path,NULL::float8 duration,0::bigint pages,0::bigint events,1::bigint weight,false::boolean has_comment,NULL::text stored_category
    FROM public.routine_feedback f
    CROSS JOIN wm
    JOIN public.sessions s ON s.id=f.session_id
    LEFT JOIN public.clubs c ON c.id=s.club_id
    LEFT JOIN public.exercises x ON x.id=f.exercise_id
    WHERE f.id > wm.routine_feedback_id AND ${clubConditions} AND ${dateRange("f.created_at")}`,
};

const watermarkCtes = `wm AS MATERIALIZED (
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

const bucket = `to_char(date_trunc($25::text,ts AT TIME ZONE 'America/Mexico_City'),'YYYY-MM-DD HH24:MI')`;
const category = `CASE WHEN comment IS NULL THEN stored_category WHEN comment ~* 'error|falla|no carga|no funciona|no abre|no reproduce|pantalla|conexi[oó]n|se traba|bug|video' THEN 'technical' WHEN comment ~* 'c[oó]mo|t[eé]cnica|postura|ejecut|no entiendo|explic|duda|instrucci|movimiento' THEN 'execution' WHEN comment ~* 'sugier|suger|podr[ií]an|deber[ií]an|agregar|a[ñn]adir|mejorar|me gustar[ií]a|propongo' THEN 'suggestion' ELSE 'other' END`;
const baseFilters = `${range} AND ${dimensions}`;
const countRow = (id: string, label = id, value = "sum(weight)", series = "'Total'") =>
  `SELECT (${id})::text id,(${label})::text label,(${value})::float8 value,sum(weight)::float8 sample,${series}::text series FROM filtered`;
const sorted = ` ORDER BY CASE WHEN $26='asc' THEN value END ASC,CASE WHEN $26<>'asc' THEN value END DESC,id LIMIT $27::int`;

async function runChart(id: string, filters: Filters): Promise<ChartResult> {
  const chart = getChart(id);
  if (!chart) throw new Error("Gráfica no válida.");
  const cold = isColdAnalyticsEnabled();
  const metadata = await getAnalyticsMetadata();
  const f = validateFilters(chart, metadata, filters);
  const requestUpdatedAt = new Date().toISOString();
  if (!f.from || !f.to) {
    return { rows: [], updatedAt: requestUpdatedAt, sample: 0, unit: "registros" };
  }

  const hotCommentStart = hotCommentStartDate(metadata.dates.feedback);
  const updatedAt = cold ? metadata.updatedAt || requestUpdatedAt : requestUpdatedAt;
  const list = (value?: string) => (value ? value.split(",") : null);
  const v = [
    f.from,
    f.to,
    list(f.city),
    list(f.club),
    f.routine || null,
    f.level || null,
    f.day || null,
    f.exercise || null,
    f.muscle || null,
    f.zone || null,
    f.event || null,
    f.emoji || null,
    f.comments || "all",
    f.search || null,
    f.category || null,
    f.os || null,
    f.durationMin || null,
    f.durationMax || null,
    list(f.weekdays),
    f.hourMin || 0,
    f.hourMax || 23,
    f.rating || null,
    f.mode || null,
    f.metric || null,
    f.granularity || "day",
    f.order || "desc",
    f.limit === "all" || !chart.controls.some((c) => c.key === "limit")
      ? null
      : Number(f.limit || 10),
    Number(f.minSample || 1),
    f.grouping || null,
    f.breakdown || null,
    f.feedbackType || "all",
    f.selection || null,
  ];

  // Every statement references all fixed parameters, so pg can infer their types consistently.
  const parameters = `args AS (SELECT $1::text,$2::text,$3::text[],$4::text[],$5::text,$6::int,$7::int,$8::text,$9::text,$10::text,$11::text,$12::text,$13::text,$14::text,$15::text,$16::text,$17::float8,$18::float8,$19::int[],$20::int,$21::int,$22::text,$23::text,$24::text,$25::text,$26::text,$27::int,$28::int,$29::text,$30::text,$31::text,$32::text)`;
  const cteHeader = cold ? `${parameters},${watermarkCtes}` : parameters;
  const activeSources = cold ? coldHybridSources : rawSources;
  const cohort = `SELECT * FROM (${activeSources.sessions}) s`;
  const cohortWithStats = `SELECT s.*,
    CASE WHEN s.is_cold THEN s.pages ELSE (SELECT count(*) FROM public.page_views p WHERE p.session_id=s.session_id) END session_pages,
    CASE WHEN s.is_cold THEN s.events ELSE (SELECT count(*) FROM public.events e WHERE e.session_id=s.session_id) END session_events
    FROM (${activeSources.sessions}) s`;

  const routineExistsForSession = cold
    ? `((s.is_cold AND EXISTS(SELECT 1 FROM analytics.page_view_session_hour p WHERE p.session_id=s.session_id AND p.routine=$5))
        OR (NOT s.is_cold AND EXISTS(SELECT 1 FROM public.page_views p WHERE p.session_id=s.session_id AND p.routine::text=$5)))`
    : `EXISTS(SELECT 1 FROM public.page_views p WHERE p.session_id=s.session_id AND p.routine::text=$5)`;

  const eventExistsForSession = cold
    ? `((s.is_cold AND EXISTS(SELECT 1 FROM analytics.event_session_hour e WHERE e.session_id=s.session_id AND ($5::text IS NULL OR e.routine=$5) AND ($6::int IS NULL OR e.level_id=$6) AND ($7::int IS NULL OR e.day_routine=$7) AND ($8::text IS NULL OR e.exercise_id=$8)))
        OR (NOT s.is_cold AND EXISTS(SELECT 1 FROM public.events e WHERE e.session_id=s.session_id AND ($5::text IS NULL OR e.routine::text=$5) AND ($6::int IS NULL OR e.level_id=$6) AND ($7::int IS NULL OR e.day_routine=$7) AND ($8::text IS NULL OR e.exercise_id=$8))))`
    : `EXISTS(SELECT 1 FROM public.events e WHERE e.session_id=s.session_id AND ($5::text IS NULL OR e.routine::text=$5) AND ($6::int IS NULL OR e.level_id=$6) AND ($7::int IS NULL OR e.day_routine=$7) AND ($8::text IS NULL OR e.exercise_id=$8))`;

  const source = sourceFor(chart, f);
  const useHotOnlyFeedback = Boolean(id === "comentarios" && cold && f.search);
  const base = useHotOnlyFeedback
    ? rawSources.feedback
    : activeSources[source === "traffic" ? "sessions" : source];

  let extra = "";
  let sql = "";
  let unit = "registros";
  if (id === "rutinas" || id === "niveles") extra = ` AND page_path LIKE '/routine/%'`;
  if (["ejercicios", "grupos-musculares", "dias-rutina"].includes(id)) {
    extra = ` AND event_type='exercise_view'`;
  }
  if (id === "valoraciones-ejercicios") {
    extra = ` AND event_type='feedback_exercise' AND exercise_id IS NOT NULL`;
  }
  if (id === "satisfaccion-rutinas-sedes" && f.mode === "routine") {
    extra = ` AND event_type='feedback_routine'`;
  }
  if (["satisfaccion", "comentarios"].includes(id)) {
    extra += ` AND ($13='all' OR ($13='yes' AND has_comment) OR ($13='no' AND NOT has_comment))`;
  }

  let cte = `WITH ${useHotOnlyFeedback ? parameters : cteHeader},base AS (${base}),filtered AS (SELECT *,${category} category FROM base WHERE ${baseFilters}${extra})`;

  switch (id) {
    case "trafico": {
      cte = `WITH ${cteHeader},base AS (SELECT ts,'Sesiones' series,weight FROM (${activeSources.sessions}) a UNION ALL SELECT ts,'Páginas vistas',weight FROM (${activeSources.page_views}) b),filtered AS (SELECT * FROM base WHERE ${range} AND ($24::text IS NULL))`;
      sql = `SELECT ${bucket} id,${bucket} label,sum(weight)::float8 value,sum(weight)::float8 sample,series FROM filtered WHERE ($32::text IS NULL OR ${bucket}=$32) AND (${f.series === "sessions" ? "series='Sesiones'" : f.series === "pages" ? "series='Páginas vistas'" : "true"}) GROUP BY 1,2,5 ORDER BY 1`;
      break;
    }
    case "horarios":
      sql = `SELECT extract(isodow FROM ts AT TIME ZONE 'America/Mexico_City')::int::text id,extract(hour FROM ts AT TIME ZONE 'America/Mexico_City')::int::text label,sum(weight)::float8 value,sum(weight)::float8 sample,'Sesiones' series FROM filtered WHERE ($19::int[] IS NULL OR extract(isodow FROM ts AT TIME ZONE 'America/Mexico_City')::int=ANY($19)) AND extract(hour FROM ts AT TIME ZONE 'America/Mexico_City') BETWEEN $20 AND $21 AND ($32::text IS NULL OR extract(isodow FROM ts AT TIME ZONE 'America/Mexico_City')::int::text || ':' || extract(hour FROM ts AT TIME ZONE 'America/Mexico_City')::int::text=$32) GROUP BY 1,2 ORDER BY 1,2`;
      break;
    case "compromiso": {
      cte = `WITH ${cteHeader},cohort AS (${cohortWithStats}),base AS (SELECT s.* FROM cohort s WHERE ($5::text IS NULL OR ${routineExistsForSession})),filtered AS (SELECT * FROM base WHERE ($17::float8 IS NULL OR duration >= $17) AND ($18::float8 IS NULL OR duration <= $18))`;
      const expression =
        f.metric === "bounce"
          ? "100.0*sum(weight) FILTER(WHERE session_pages=1 OR session_events=0)/nullif(sum(weight),0)"
          : f.metric === "depth"
            ? "sum(session_pages*weight)/nullif(sum(weight),0)"
            : "sum(duration*weight)/nullif(sum(weight),0)";
      sql = `SELECT ${bucket} id,${bucket} label,(${expression})::float8 value,sum(weight)::float8 sample,'${f.metric === "duration" ? "Media" : "Total"}' series FROM filtered WHERE ($32::text IS NULL OR ${bucket}=$32) GROUP BY 1,2`;
      if (f.metric === "duration") {
        sql += ` UNION ALL SELECT ${bucket},${bucket},percentile_cont(0.5) WITHIN GROUP(ORDER BY duration)::float8,sum(weight)::float8,'Mediana' FROM filtered WHERE ($32::text IS NULL OR ${bucket}=$32) GROUP BY 1,2`;
      }
      sql += " ORDER BY 1,5";
      unit = f.metric === "duration" ? "minutos" : f.metric === "bounce" ? "%" : "páginas/sesión";
      break;
    }
    case "rutinas":
      sql =
        countRow("routine", "routine", f.metric === "sessions" ? "count(distinct session_id)" : "sum(weight)") +
        ` WHERE routine IS NOT NULL AND ($32::text IS NULL OR routine=$32) GROUP BY routine${sorted}`;
      break;
    case "niveles":
      sql = `SELECT rl.id::text id,rl.label,coalesce(sum(f.weight),0)::float8 value,coalesce(sum(f.weight),0)::float8 sample,coalesce(f.routine,'Sin rutina') series FROM routine_levels rl LEFT JOIN filtered f ON f.level_id=rl.id WHERE ($6::int IS NULL OR rl.id=$6) AND ($32::text IS NULL OR rl.id::text=$32) GROUP BY rl.id,rl.label,f.routine ORDER BY rl.id`;
      break;
    case "ejercicios":
      sql = `SELECT x.id,x.name label,coalesce(sum(f.weight),0)::float8 value,coalesce(sum(f.weight),0)::float8 sample,'Consultas' series FROM exercises x LEFT JOIN filtered f ON f.exercise_id=x.id WHERE ($8::text IS NULL OR x.id=$8) AND ($9::text IS NULL OR x.muscle_group=$9) AND ($10::text IS NULL OR x.zone=$10) AND ($32::text IS NULL OR x.id=$32) GROUP BY x.id,x.name${sorted}`;
      break;
    case "grupos-musculares": {
      const dimension =
        f.grouping === "zone"
          ? "coalesce(zone,'Sin catalogar')"
          : "coalesce(muscle_group,'Sin catalogar')";
      sql = countRow(dimension) + ` WHERE ($32::text IS NULL OR ${dimension}=$32) GROUP BY 1,2 ORDER BY value DESC`;
      break;
    }
    case "dias-rutina":
      sql =
        countRow(
          "day_routine",
          "'Día ' || day_routine",
          f.metric === "sessions" ? "count(distinct session_id)" : "sum(weight)",
          f.breakdown === "level" ? "coalesce('Nivel ' || level_id,'Sin nivel')" : "'Total'"
        ) + ` WHERE day_routine IS NOT NULL AND ($32::text IS NULL OR day_routine::text=$32) GROUP BY 1,2,5 ORDER BY 1`;
      break;
    case "satisfaccion":
      sql =
        countRow("emoji") +
        ` WHERE emoji IN ('happy','neutral','sad') AND ($32::text IS NULL OR emoji=$32) GROUP BY emoji ORDER BY emoji`;
      break;
    case "valoraciones-ejercicios":
      sql = `SELECT exercise_id id,max(exercise_name) label,coalesce(sum(weight) FILTER(WHERE rating='liked'),0)::float8 value,sum(weight)::float8 sample,'Me gusta' series FROM filtered WHERE ($32::text IS NULL OR exercise_id=$32) GROUP BY exercise_id HAVING sum(weight) >= $28 UNION ALL SELECT exercise_id,max(exercise_name),-coalesce(sum(weight) FILTER(WHERE rating='disliked'),0)::float8,sum(weight)::float8,'No me gusta' FROM filtered WHERE ($32::text IS NULL OR exercise_id=$32) GROUP BY exercise_id HAVING sum(weight) >= $28 ORDER BY ${f.order === "asc" ? "value ASC" : "value DESC"},id`;
      break;
    case "comentarios":
      sql =
        countRow("category") +
        ` WHERE has_comment AND ($14::text IS NULL OR (comment IS NOT NULL AND strpos(lower(comment),lower($14))>0)) AND ($15::text IS NULL OR category=$15) AND ($32::text IS NULL OR category=$32) GROUP BY category ORDER BY value DESC`;
      break;
    case "satisfaccion-rutinas-sedes": {
      const grouping = f.mode === "routine" ? "routine" : "coalesce(club_id,'Sin sede')";
      const label = f.mode === "routine" ? "routine" : "coalesce(club_name,'Sin sede')";
      const positive = f.mode === "routine" ? "rating='liked'" : "emoji='happy'";
      const valid =
        f.mode === "routine"
          ? "rating IN ('liked','disliked')"
          : "emoji IN ('happy','neutral','sad')";
      sql =
        countRow(
          grouping,
          label,
          `coalesce(100.0*sum(weight) FILTER(WHERE ${positive})/nullif(sum(weight),0),0)`
        ) + ` WHERE ${valid} AND ($32::text IS NULL OR (${grouping})=$32) GROUP BY 1,2 HAVING sum(weight) >= $28${sorted}`;
      unit = "%";
      break;
    }
    case "sedes":
    case "ciudades": {
      const group = id === "sedes" ? "coalesce(club_id,'Sin sede')" : "coalesce(city,'Sin ciudad')";
      const label = id === "sedes" ? "coalesce(club_name,'Sin sede')" : group;
      if (f.metric !== "satisfaction") {
        const sessionSource =
          f.metric === "pages" || f.metric === "events" || f.metric === "engagement"
            ? cohortWithStats
            : cohort;
        cte = `WITH ${cteHeader},cohort AS (${sessionSource}),filtered AS (SELECT * FROM cohort)`;
      }
      const measure =
        f.metric === "pages"
          ? "sum(session_pages)"
          : f.metric === "events"
            ? "sum(session_events)"
            : f.metric === "engagement"
              ? "avg(session_events)"
              : f.metric === "satisfaction"
                ? "coalesce(100.0*sum(weight) FILTER(WHERE emoji='happy')/nullif(sum(weight),0),0)"
                : "sum(weight)";
      sql =
        countRow(group, label, measure) +
        ` WHERE ($32::text IS NULL OR (${group})=$32)${f.metric === "satisfaction" ? " AND emoji IN ('happy','neutral','sad')" : ""} GROUP BY 1,2 HAVING sum(weight) >= $28${id === "ciudades" ? " ORDER BY value DESC" : sorted}`;
      unit =
        f.metric === "engagement"
          ? "eventos/sesión"
          : f.metric === "satisfaction"
            ? "%"
            : f.metric === "pages"
              ? "páginas"
              : f.metric === "events"
                ? "eventos"
                : "sesiones";
      break;
    }
    case "embudo": {
      const minSignalTs = `($1::date::timestamp AT TIME ZONE 'America/Mexico_City')`;
      const signalsSql = cold
        ? `SELECT j.session_id,j.signal_at,j.signal_type,j.routine,j.level_id
           FROM analytics.journey_signal j JOIN cohort c ON c.session_id=j.session_id
           WHERE j.signal_at >= ${minSignalTs} AND j.signal_at >= c.ts
           UNION ALL
           SELECT e.session_id,e.created_at,e.type::text,e.routine::text,e.level_id
           FROM public.events e CROSS JOIN wm JOIN cohort s ON s.session_id=e.session_id
           WHERE e.id > wm.events_id AND e.created_at >= ${minSignalTs} AND e.created_at >= s.ts AND e.type::text IN ('routine_view','exercise_view')
           UNION ALL
           SELECT f.session_id,f.created_at,'general_feedback',NULL::text,NULL::smallint
           FROM public.feedback f CROSS JOIN wm JOIN cohort s ON s.session_id=f.session_id
           WHERE f.id > wm.feedback_id AND f.created_at >= ${minSignalTs} AND f.created_at >= s.ts
           UNION ALL
           SELECT rf.session_id,rf.created_at,
                  CASE rf.type::text WHEN 'feedback_routine' THEN 'routine_feedback' ELSE 'exercise_feedback' END,
                  rf.routine::text,rf.level_id
           FROM public.routine_feedback rf CROSS JOIN wm JOIN cohort s ON s.session_id=rf.session_id
           WHERE rf.id > wm.routine_feedback_id AND rf.created_at >= ${minSignalTs} AND rf.created_at >= s.ts`
        : `SELECT e.session_id,e.created_at AS signal_at,e.type::text AS signal_type,e.routine::text AS routine,e.level_id
           FROM public.events e JOIN cohort s ON s.session_id=e.session_id
           WHERE e.created_at >= ${minSignalTs} AND e.created_at >= s.ts AND e.type::text IN ('routine_view','exercise_view')
           UNION ALL
           SELECT f.session_id,f.created_at,'general_feedback',NULL::text,NULL::smallint
           FROM public.feedback f JOIN cohort s ON s.session_id=f.session_id
           WHERE f.created_at >= ${minSignalTs} AND f.created_at >= s.ts
           UNION ALL
           SELECT rf.session_id,rf.created_at,
                  CASE rf.type::text WHEN 'feedback_routine' THEN 'routine_feedback' ELSE 'exercise_feedback' END,
                  rf.routine::text,rf.level_id
           FROM public.routine_feedback rf JOIN cohort s ON s.session_id=rf.session_id
           WHERE rf.created_at >= ${minSignalTs} AND rf.created_at >= s.ts`;

      cte = `WITH ${cteHeader},cohort AS MATERIALIZED (${cohort}),signals AS MATERIALIZED (
        ${signalsSql}
      ),journey_events AS MATERIALIZED (
        SELECT * FROM signals WHERE signal_type IN ('routine_view','exercise_view')
          AND ($5::text IS NULL OR routine=$5) AND ($6::int IS NULL OR level_id=$6)
      ),routine_step AS (
        SELECT s.session_id id,min(e.signal_at) routine_at FROM cohort s
        LEFT JOIN journey_events e ON e.session_id=s.session_id AND e.signal_type='routine_view'
        GROUP BY s.session_id
      ),exercise_step AS MATERIALIZED (
        SELECT r.id,r.routine_at,min(e.signal_at) exercise_at FROM routine_step r
        LEFT JOIN journey_events e ON e.session_id=r.id AND e.signal_type='exercise_view'
          AND e.signal_at>=r.routine_at GROUP BY r.id,r.routine_at
      ),feedback_sessions AS (
        SELECT DISTINCT x.id FROM exercise_step x JOIN signals f ON f.session_id=x.id AND f.signal_at>=x.exercise_at
        WHERE f.signal_type='general_feedback' AND $31 IN ('all','general')
        UNION
        SELECT DISTINCT x.id FROM exercise_step x JOIN signals f ON f.session_id=x.id AND f.signal_at>=x.exercise_at
        WHERE f.signal_type IN ('routine_feedback','exercise_feedback')
          AND ($31='all' OR ($31='routine' AND f.signal_type='routine_feedback') OR ($31='exercise' AND f.signal_type='exercise_feedback'))
          AND ($5::text IS NULL OR f.routine=$5) AND ($6::int IS NULL OR f.level_id=$6)
      ),journey AS (SELECT x.*,f.id IS NOT NULL has_feedback FROM exercise_step x LEFT JOIN feedback_sessions f ON f.id=x.id),
      filtered AS (SELECT * FROM journey WHERE $32::text IS NULL OR CASE $32 WHEN '1' THEN true WHEN '2' THEN routine_at IS NOT NULL WHEN '3' THEN exercise_at IS NOT NULL WHEN '4' THEN has_feedback ELSE false END)`;
      sql = `SELECT '1' id,'Sesiones' label,count(*)::float8 value,count(*)::float8 sample,'Sesiones' series FROM filtered UNION ALL SELECT '2','Consulta de rutina',count(*) FILTER(WHERE routine_at IS NOT NULL)::float8,count(*)::float8,'Sesiones' FROM filtered UNION ALL SELECT '3','Consulta de ejercicio',count(*) FILTER(WHERE exercise_at IS NOT NULL)::float8,count(*)::float8,'Sesiones' FROM filtered UNION ALL SELECT '4','Feedback posterior',count(*) FILTER(WHERE has_feedback)::float8,count(*)::float8,'Sesiones' FROM filtered ORDER BY id`;
      unit = "sesiones";
      break;
    }
    case "ultimo-paso": {
      cte = `WITH ${cteHeader},cohort AS (${cohort}),selected AS (
        SELECT s.* FROM cohort s WHERE ($5::text IS NULL AND $6::int IS NULL AND $7::int IS NULL AND $8::text IS NULL)
          OR ${eventExistsForSession}
      ),filtered AS (SELECT s.session_id id,s.weight,
        coalesce(CASE WHEN s.is_cold THEN s.last_event_type ELSE latest.type::text END,'Sin eventos') event_type,
        coalesce(CASE WHEN s.is_cold THEN s.last_exercise_id ELSE latest_exercise.exercise_id END,'Sin ejercicio') exercise_id,
        coalesce(CASE WHEN s.is_cold THEN ex_cold.name ELSE ex.name END,
                 CASE WHEN s.is_cold THEN s.last_exercise_name ELSE latest_exercise.exercise_name END,'Sin ejercicio') exercise_name
        FROM selected s
        LEFT JOIN LATERAL (SELECT e.type FROM public.events e WHERE e.session_id=s.session_id
          ORDER BY e.created_at DESC,e.id DESC LIMIT 1) latest ON NOT s.is_cold
        LEFT JOIN LATERAL (SELECT e.exercise_id,e.exercise_name FROM public.events e
          WHERE e.session_id=s.session_id AND e.exercise_id IS NOT NULL
          ORDER BY e.created_at DESC,e.id DESC LIMIT 1) latest_exercise ON NOT s.is_cold
        LEFT JOIN public.exercises ex ON ex.id=latest_exercise.exercise_id
        LEFT JOIN public.exercises ex_cold ON ex_cold.id=s.last_exercise_id)`;
      const dimension = f.grouping === "exercise" ? "exercise_id" : "event_type";
      sql =
        countRow(dimension, f.grouping === "exercise" ? "exercise_name" : dimension) +
        ` WHERE ($32::text IS NULL OR ${dimension}=$32) GROUP BY 1,2${sorted}`;
      unit = "sesiones";
      break;
    }
    case "interacciones":
      sql =
        f.grouping === "time"
          ? countRow(bucket, bucket, "sum(weight)", "event_type") +
          ` WHERE ($32::text IS NULL OR ${bucket}=$32) GROUP BY 1,2,5 ORDER BY 1`
          : countRow("event_type") +
          ` WHERE ($32::text IS NULL OR event_type=$32) GROUP BY event_type ORDER BY value DESC`;
      break;
    case "sistemas-operativos":
      sql =
        countRow("coalesce(os,'Desconocido')") +
        ` WHERE ($32::text IS NULL OR coalesce(os,'Desconocido')=$32) GROUP BY os${sorted}`;
      break;
  }

  if (sql.endsWith(sorted)) {
    sql = `SELECT * FROM (${sql.slice(0, -sorted.length)}) ranked${sorted}`;
  }

  let queryValues = v;
  let skipMainQuery = false;
  if (useHotOnlyFeedback && hotCommentStart) {
    if (f.to < hotCommentStart) {
      skipMainQuery = true;
    } else if (f.from < hotCommentStart) {
      queryValues = [hotCommentStart, ...v.slice(1)];
    }
  }

  const rawRows = skipMainQuery
    ? []
    : (await query<Datum>(`${cte} ${sql}`, queryValues)).rows;

  let rows = rawRows.map((r) => ({
    ...r,
    label: labelFor(r.label),
    series: labelFor(r.series),
  }));
  const sample =
    id === "embudo"
      ? rows[0]?.sample || 0
      : rows.reduce(
        (total, r) =>
          total + (r.series === "Mediana" || r.series === "No me gusta" ? 0 : r.sample),
        0
      );

  if (f.display === "percent") {
    const total = rows.reduce((sum, r) => sum + r.value, 0);
    rows = rows.map((r) => ({ ...r, value: total ? (r.value / total) * 100 : 0 }));
    unit = "%";
  }

  const data: ChartResult = { rows, sample, unit, updatedAt };

  if (id === "satisfaccion") {
    data.trend = (
      await query<Datum>(
        `${cte} SELECT ${bucket} id,${bucket} label,(100.0*sum(weight) FILTER(WHERE emoji='happy')/nullif(sum(weight),0))::float8 value,sum(weight)::float8 sample,'Satisfacción (%)' series FROM filtered WHERE emoji IN ('happy','neutral','sad') AND ($32::text IS NULL OR emoji=$32) GROUP BY 1,2 ORDER BY 1`,
        v
      )
    ).rows;
  }

  if (id === "comentarios") {
    const effectiveFrom =
      cold && hotCommentStart && f.from < hotCommentStart ? hotCommentStart : f.from;

    if (cold && hotCommentStart && f.to < hotCommentStart) {
      data.comments = [];
      data.commentTotal = 0;
    } else {
      const hotFeedbackCte = `WITH ${parameters},base AS (${rawSources.feedback}),filtered AS (SELECT *,${category} category FROM base WHERE ${baseFilters}${extra})`;
      const commentValues = [effectiveFrom, ...v.slice(1), (Number(f.page || 1) - 1) * 20];
      const commentWhere = `has_comment AND comment IS NOT NULL AND ($14::text IS NULL OR strpos(lower(comment),lower($14))>0) AND ($15::text IS NULL OR category=$15) AND ($32::text IS NULL OR category=$32)`;
      const comments = await query<{
        id: string;
        comment: string;
        emoji: string;
        category: string;
        date: string;
        club: string;
        total: string;
      }>(
        `${cold ? hotFeedbackCte : cte} SELECT id::text,comment,emoji,category,to_char(ts AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD HH24:MI') date,coalesce(club_name,'Sin sede') club,count(*) OVER()::text total FROM filtered WHERE ${commentWhere} ORDER BY ts DESC,id DESC LIMIT 20 OFFSET $33::int`,
        commentValues
      );
      data.comments = comments.rows.map((row) => ({
        id: row.id,
        comment: row.comment,
        emoji: row.emoji,
        category: row.category,
        date: row.date,
        club: row.club,
      }));
      data.commentTotal = Number(comments.rows[0]?.total || 0);
    }

    if (cold && hotCommentStart && f.from < hotCommentStart) {
      data.notice = f.search
        ? "La búsqueda de texto se aplica solo a los últimos 30 días registrados; el periodo histórico queda fuera de los resultados porque solo conserva categorías agregadas."
        : "El texto y la búsqueda de comentarios solo están disponibles dentro de los últimos 30 días registrados; el periodo histórico muestra únicamente las categorías agregadas.";
    }
  }

  return data;
}

async function limitedChart(id: string, filters: Filters, key: string): Promise<ChartResult> {
  if (state.active >= 3) await new Promise<void>((resolve) => state.queue.push(resolve));
  else state.active++;
  try {
    const value = await runChart(id, filters);
    if (state.charts.size >= 128) state.charts.delete(state.charts.keys().next().value!);
    state.charts.set(key, { value, expires: Date.now() + CACHE_MS });
    return value;
  } finally {
    const next = state.queue.shift();
    if (next) next();
    else state.active--;
  }
}

export async function getChartData(id: string, filters: Filters): Promise<ChartResult> {
  if (!process.env.DATABASE_URL?.trim()) {
    return {
      rows: [],
      sample: 0,
      unit: "registros",
      updatedAt: new Date().toISOString(),
      error: "Los datos no están disponibles. Configura la conexión y vuelve a cargar.",
    };
  }
  try {
    const key = JSON.stringify([
      isColdAnalyticsEnabled(),
      id,
      Object.entries(filters).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const cached = state.charts.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    state.charts.delete(key);
    let pending = state.inFlight.get(key);
    if (!pending) {
      pending = limitedChart(id, filters, key);
      state.inFlight.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (state.inFlight.get(key) === pending) state.inFlight.delete(key);
    }
  } catch (error) {
    const message =
      error instanceof Error &&
        /Selecciona|Filtros|Valor no válido|intervalo horario|duración mínima|Página no válida/.test(
          error.message
        )
        ? error.message
        : "No se pudo consultar esta gráfica. Vuelve a intentarlo.";
    return {
      rows: [],
      sample: 0,
      unit: "registros",
      updatedAt: new Date().toISOString(),
      error: message,
    };
  }
}
