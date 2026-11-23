-- PoC aggregates for historical analytics. Run once with a database owner role.
-- This file is intentionally separate from init.sql and is not run by the app/build.
CREATE SCHEMA IF NOT EXISTS analytics;

CREATE TABLE IF NOT EXISTS analytics.session_summary (
    session_id bigint PRIMARY KEY,
    session_date date NOT NULL,
    first_seen_at timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL,
    club_id text,
    city text,
    os text,
    browser text,
    device text,
    duration_seconds numeric NOT NULL DEFAULT 0,
    page_view_count bigint NOT NULL DEFAULT 0,
    event_count bigint NOT NULL DEFAULT 0,
    bounce boolean NOT NULL DEFAULT false,
    last_event_at timestamptz,
    last_event_id bigint,
    last_event_type text,
    last_exercise_at timestamptz,
    last_exercise_id text,
    last_exercise_name text,
    last_general_feedback_at timestamptz,
    refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_summary_date_club_city_idx
    ON analytics.session_summary (session_date, club_id, city);
CREATE INDEX IF NOT EXISTS session_summary_date_os_idx
    ON analytics.session_summary (session_date, os);

CREATE TABLE IF NOT EXISTS analytics.page_view_session_hour (
    hour_local timestamp without time zone NOT NULL,
    session_id bigint NOT NULL,
    routine text,
    level_id smallint,
    is_routine_page boolean NOT NULL,
    view_count bigint NOT NULL,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT
        (hour_local, session_id, routine, level_id, is_routine_page)
);
CREATE INDEX IF NOT EXISTS page_view_session_hour_filter_idx
    ON analytics.page_view_session_hour (hour_local, routine, level_id, session_id);
CREATE INDEX IF NOT EXISTS page_view_session_hour_session_idx
    ON analytics.page_view_session_hour (session_id, routine);

CREATE TABLE IF NOT EXISTS analytics.event_session_hour (
    hour_local timestamp without time zone NOT NULL,
    session_id bigint NOT NULL,
    event_type text NOT NULL,
    routine text,
    level_id smallint,
    day_routine integer,
    exercise_id text,
    exercise_name text NOT NULL,
    muscle_group text,
    zone text,
    event_count bigint NOT NULL,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT
        (hour_local, session_id, event_type, routine, level_id,
         day_routine, exercise_id, exercise_name, muscle_group, zone)
);
CREATE INDEX IF NOT EXISTS event_session_hour_chart_idx
    ON analytics.event_session_hour
        (hour_local, event_type, routine, level_id, day_routine, exercise_id);
CREATE INDEX IF NOT EXISTS event_session_hour_session_idx
    ON analytics.event_session_hour
        (session_id, routine, level_id, day_routine, exercise_id);

CREATE TABLE IF NOT EXISTS analytics.feedback_session_hour (
    hour_local timestamp without time zone NOT NULL,
    session_id bigint NOT NULL,
    emoji text,
    has_comment boolean NOT NULL,
    comment_category text,
    feedback_count bigint NOT NULL,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT
        (hour_local, session_id, emoji, has_comment, comment_category)
);
CREATE INDEX IF NOT EXISTS feedback_session_hour_chart_idx
    ON analytics.feedback_session_hour (hour_local, emoji, comment_category);

CREATE TABLE IF NOT EXISTS analytics.routine_feedback_session_hour (
    hour_local timestamp without time zone NOT NULL,
    session_id bigint NOT NULL,
    feedback_type text NOT NULL,
    value text NOT NULL,
    routine text,
    level_id smallint,
    day_routine integer,
    exercise_id text,
    feedback_count bigint NOT NULL,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT
        (hour_local, session_id, feedback_type, value,
         routine, level_id, day_routine, exercise_id)
);
CREATE INDEX IF NOT EXISTS routine_feedback_session_hour_chart_idx
    ON analytics.routine_feedback_session_hour
        (hour_local, feedback_type, routine, level_id, day_routine, exercise_id);

CREATE TABLE IF NOT EXISTS analytics.journey_signal (
    source_name text NOT NULL CHECK
        (source_name IN ('events', 'feedback', 'routine_feedback')),
    source_id bigint NOT NULL,
    session_id bigint NOT NULL,
    signal_at timestamptz NOT NULL,
    signal_type text NOT NULL CHECK
        (signal_type IN
            ('routine_view', 'exercise_view', 'general_feedback',
             'routine_feedback', 'exercise_feedback')),
    routine text,
    level_id smallint,
    PRIMARY KEY (source_name, source_id)
);
CREATE INDEX IF NOT EXISTS journey_signal_session_time_idx
    ON analytics.journey_signal (session_id, signal_at, signal_type);
CREATE INDEX IF NOT EXISTS journey_signal_filter_idx
    ON analytics.journey_signal
        (signal_type, routine, level_id, signal_at, session_id);

CREATE TABLE IF NOT EXISTS analytics.daily_overview (
    activity_date date PRIMARY KEY,
    sessions bigint NOT NULL DEFAULT 0,
    page_views bigint NOT NULL DEFAULT 0,
    events bigint NOT NULL DEFAULT 0,
    feedback bigint NOT NULL DEFAULT 0,
    routine_feedback bigint NOT NULL DEFAULT 0,
    happy_feedback bigint NOT NULL DEFAULT 0,
    valid_feedback bigint NOT NULL DEFAULT 0,
    commented_feedback bigint NOT NULL DEFAULT 0,
    refreshed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS analytics.observed_dimension (
    source_name text NOT NULL,
    dimension text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (source_name, dimension, value)
);

CREATE TABLE IF NOT EXISTS analytics.refresh_state (
    source_name text PRIMARY KEY,
    last_source_id bigint NOT NULL DEFAULT 0,
    last_success_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS analytics.refresh_runs (
    run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    trigger_name text NOT NULL CHECK (trigger_name IN ('cron', 'manual')),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    watermark_before jsonb,
    watermark_after jsonb,
    rows_processed bigint NOT NULL DEFAULT 0,
    sqlstate char(5),
    error_category text
);

-- The web application's role remains read-only. Provision a dedicated worker role
-- out of band with SELECT on required public sources and DML on analytics only.
