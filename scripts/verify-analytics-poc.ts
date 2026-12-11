import { loadEnvConfig } from "@next/env";
import { performance } from "node:perf_hooks";
import { CHARTS, sourceFor, type Filters } from "../src/lib/analytics/registry";
import { defaultsFor } from "../src/lib/analytics/filters";
import { query } from "../src/lib/database";
import {
  clearAnalyticsCache,
  getAnalyticsMetadata,
  getChartData,
  primeAnalyticsMetadata,
} from "../src/lib/database/analytics";
import { getFilteredSessions, getGlobalMetrics } from "../src/lib/database/queries";

loadEnvConfig(process.cwd(), true);

function percentile(sortedMs: number[], p: number): number {
  if (!sortedMs.length) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.ceil((p / 100) * sortedMs.length) - 1);
  return sortedMs[Math.max(0, idx)];
}

function approxEqual(a: number, b: number, epsilon = 1e-6): boolean {
  return Math.abs(a - b) <= epsilon;
}

async function closePool() {
  const g = globalThis as typeof globalThis & {
    sitelsegPool?: { end: () => Promise<void> };
  };
  await g.sitelsegPool?.end();
}

async function main() {
  if (!process.env.DATABASE_URL?.trim()) {
    console.error("Falta configurar DATABASE_URL en .env.local o en el entorno.");
    process.exitCode = 1;
    return;
  }

  let failures = 0;

  try {
    console.log("=== 1. Verificación de permisos y cursores en analytics ===");
    const privRes = await query<{ current_user: string; can_write: boolean }>(
      `SELECT current_user,
              has_table_privilege(current_user, 'analytics.refresh_state', 'INSERT') AS can_write`
    );
    const { current_user: dbUser, can_write: canWrite } = privRes.rows[0];
    if (canWrite) {
      console.warn(
        `[ADVERTENCIA] El rol actual (${dbUser}) tiene permiso de escritura sobre analytics. Usa un rol de solo lectura para DATABASE_URL en producción.`
      );
    } else {
      console.log(`[OK] El rol de aplicación (${dbUser}) es de solo lectura sobre analytics.`);
    }

    const sources = [
      "sessions",
      "page_views",
      "events",
      "feedback",
      "routine_feedback",
    ] as const;

    let maxDelta = BigInt(0);
    for (const source of sources) {
      const wmRes = await query<{ cursor_id: string; max_id: string }>(
        `SELECT
           coalesce((SELECT last_source_id FROM analytics.refresh_state WHERE source_name = $1), 0)::text AS cursor_id,
           coalesce((SELECT max(id) FROM public.${source}), 0)::text AS max_id`,
        [source]
      );
      const { cursor_id: cursorId, max_id: maxId } = wmRes.rows[0];
      const delta = BigInt(maxId) - BigInt(cursorId);
      if (delta > maxDelta) maxDelta = delta;
      console.log(
        `  - ${source.padEnd(17)} cursor=${cursorId.padStart(10)} | max=${maxId.padStart(10)} | delta=${delta}`
      );
      if (BigInt(maxId) > BigInt(0) && BigInt(cursorId) === BigInt(0)) {
        console.error(`[ERROR] La fuente ${source} aún no tiene backfill en analytics.refresh_state.`);
        failures += 1;
      }
    }

    if (maxDelta > BigInt(100_000)) {
      console.error(
        `\n[BLOQUEADO] El backfill está incompleto (delta máximo=${maxDelta}). Ejecuta primero 'npm run analytics:backfill' antes de medir las gráficas.`
      );
      process.exitCode = 1;
      return;
    }

    process.env.ANALYTICS_COLD_ENABLED = "true";
    clearAnalyticsCache();

    console.log("\n=== 2. Verificación de metadatos y vista /sesiones (modo frío) ===");
    const tMeta0 = performance.now();
    const metadata = await getAnalyticsMetadata();
    const metaMs = performance.now() - tMeta0;
    console.log(
      `[OK] getAnalyticsMetadata(): ${metaMs.toFixed(1)} ms · sesiones=${metadata.overview?.sessions ?? 0} · páginas=${metadata.overview?.pages ?? 0} · eventos=${metadata.overview?.events ?? 0}`
    );

    const tGlobal0 = performance.now();
    const globalMetrics = await getGlobalMetrics();
    const globalMs = performance.now() - tGlobal0;
    if (!globalMetrics) {
      console.error("[ERROR] getGlobalMetrics() devolvió null.");
      failures += 1;
    } else {
      console.log(
        `[OK] getGlobalMetrics(): ${globalMs.toFixed(1)} ms · rutinas=${globalMetrics.routines.length} · sedes top=${globalMetrics.topClubs.length}`
      );
    }

    const tSess0 = performance.now();
    const sessionsPage = await getFilteredSessions({ page: 1, pageSize: 20 });
    const sessMs = performance.now() - tSess0;
    console.log(
      `[OK] getFilteredSessions(): ${sessMs.toFixed(1)} ms · total=${sessionsPage.total} · página 1=${sessionsPage.sessions.length} filas`
    );

    console.log("\n=== 3. Consulta sin caché de las 18 gráficas (reciente + histórico) ===");
    const latencies: number[] = [];

    for (const chart of CHARTS) {
      clearAnalyticsCache();
      const recentFilters = defaultsFor(chart, metadata);
      const t0 = performance.now();
      const recent = await getChartData(chart.id, recentFilters);
      const recentMs = performance.now() - t0;
      latencies.push(recentMs);

      const chartDates = metadata.dates[sourceFor(chart, recentFilters)] || [];
      const histFrom = chartDates[0];
      const histTo = chartDates[Math.min(14, Math.max(0, chartDates.length - 1))];
      let histMs = 0;
      let histError: string | undefined;
      let histSample = 0;

      if (histFrom && histTo) {
        clearAnalyticsCache();
        const histFilters: Filters = { ...recentFilters, from: histFrom, to: histTo };
        const tHist0 = performance.now();
        const hist = await getChartData(chart.id, histFilters);
        histMs = performance.now() - tHist0;
        latencies.push(histMs);
        histError = hist.error;
        histSample = hist.sample;
      }

      if (recent.error || histError) {
        console.error(
          `[ERROR] ${chart.id}: reciente=${recent.error ?? "OK"} | histórico=${histError ?? "OK"}`
        );
        failures += 1;
      } else {
        console.log(
          `  [OK] ${chart.id.padEnd(27)} reciente=${recentMs.toFixed(1).padStart(7)} ms (n=${recent.sample}) | histórico=${histMs.toFixed(1).padStart(7)} ms (n=${histSample})`
        );
      }
    }

    console.log("\n=== 4. Variantes críticas de filtros y regresiones SQL ===");
    const firstRoutine = metadata.dimensions.routines?.[0]?.value;
    const firstLevel = metadata.dimensions.levels?.[0]?.value;
    const feedbackDates = metadata.dates.feedback || [];

    const variantCases: { label: string; id: string; filters: Filters }[] = [
      {
        label: "compromiso · rebote + rutina",
        id: "compromiso",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "compromiso")!, metadata),
          metric: "bounce",
          ...(firstRoutine ? { routine: firstRoutine } : {}),
        },
      },
      {
        label: "compromiso · páginas/sesión",
        id: "compromiso",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "compromiso")!, metadata),
          metric: "depth",
        },
      },
      {
        label: "embudo · rutina + nivel + feedback rutina",
        id: "embudo",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "embudo")!, metadata),
          feedbackType: "routine",
          ...(firstRoutine ? { routine: firstRoutine } : {}),
          ...(firstLevel ? { level: firstLevel } : {}),
        },
      },
      {
        label: "ultimo-paso · último ejercicio + rutina",
        id: "ultimo-paso",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "ultimo-paso")!, metadata),
          grouping: "exercise",
          ...(firstRoutine ? { routine: firstRoutine } : {}),
        },
      },
      {
        label: "comentarios · histórico con aviso",
        id: "comentarios",
        filters: {
          from: feedbackDates[0] || "",
          to: feedbackDates[Math.min(5, Math.max(0, feedbackDates.length - 1))] || "",
        },
      },
      {
        label: "comentarios · búsqueda en ventana caliente",
        id: "comentarios",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "comentarios")!, metadata),
          search: "no",
        },
      },
      {
        label: "satisfaccion-rutinas-sedes · modo rutina",
        id: "satisfaccion-rutinas-sedes",
        filters: defaultsFor(
          CHARTS.find((c) => c.id === "satisfaccion-rutinas-sedes")!,
          metadata,
          { mode: "routine" }
        ),
      },
      {
        label: "sedes · eventos por sesión",
        id: "sedes",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "sedes")!, metadata),
          metric: "engagement",
        },
      },
      {
        label: "sedes · satisfacción (%)",
        id: "sedes",
        filters: defaultsFor(CHARTS.find((c) => c.id === "sedes")!, metadata, {
          metric: "satisfaction",
        }),
      },
      {
        label: "interacciones · evolución temporal",
        id: "interacciones",
        filters: {
          ...defaultsFor(CHARTS.find((c) => c.id === "interacciones")!, metadata),
          grouping: "time",
        },
      },
    ];

    for (const testCase of variantCases) {
      if (!testCase.filters.from || !testCase.filters.to) continue;
      clearAnalyticsCache();
      const t0 = performance.now();
      const res = await getChartData(testCase.id, testCase.filters);
      const ms = performance.now() - t0;
      if (res.error) {
        console.error(`[ERROR] ${testCase.label}: ${res.error}`);
        failures += 1;
      } else {
        console.log(
          `  [OK] ${testCase.label.padEnd(43)} ${ms.toFixed(1).padStart(7)} ms · filas=${res.rows.length} · muestra=${res.sample}`
        );
      }
    }

    console.log("\n=== 5. Contraste de paridad fila por fila (frío vs directo en muestra acotada) ===");
    const parityIds = [
      "horarios",
      "compromiso",
      "satisfaccion",
      "valoraciones-ejercicios",
      "comentarios",
      "sistemas-operativos",
      "sedes",
      "ciudades",
      "embudo",
      "ultimo-paso",
    ];
    for (const id of parityIds) {
      const chart = CHARTS.find((c) => c.id === id)!;
      const srcDates = metadata.dates[sourceFor(chart, chart.defaults)] || [];
      if (srcDates.length < 2) continue;
      const sliceFilters: Filters = {
        ...chart.defaults,
        from: srcDates[0],
        to: srcDates[Math.min(1, srcDates.length - 1)],
      };

      process.env.ANALYTICS_COLD_ENABLED = "true";
      clearAnalyticsCache();
      primeAnalyticsMetadata(true, metadata);
      const coldRes = await getChartData(id, sliceFilters);

      process.env.ANALYTICS_COLD_ENABLED = "false";
      clearAnalyticsCache();
      primeAnalyticsMetadata(false, metadata);
      const rawRes = await getChartData(id, sliceFilters);

      process.env.ANALYTICS_COLD_ENABLED = "true";

      const sameRows =
        !coldRes.error &&
        !rawRes.error &&
        coldRes.rows.length === rawRes.rows.length &&
        approxEqual(coldRes.sample, rawRes.sample) &&
        coldRes.rows.every((row, idx) => {
          const other = rawRes.rows[idx];
          return (
            other &&
            row.id === other.id &&
            row.series === other.series &&
            approxEqual(row.value, other.value, 1e-4) &&
            approxEqual(row.sample, other.sample, 1e-4)
          );
        });

      if (!sameRows) {
        console.error(
          `[ERROR] Diferencia en paridad ${id}: frío(error=${coldRes.error ?? "ninguno"}, filas=${coldRes.rows.length}, muestra=${coldRes.sample}) vs directo(error=${rawRes.error ?? "ninguno"}, filas=${rawRes.rows.length}, muestra=${rawRes.sample})`
        );
        failures += 1;
      } else {
        console.log(
          `  [OK] Paridad fila por fila en ${id.padEnd(25)} (${coldRes.rows.length} filas, muestra=${coldRes.sample})`
        );
      }
    }

    // Contraste SQL directo exacto contra daily_overview:
    const sqlParity = await query<{
      cold_sessions: string;
      raw_sessions: string;
      cold_feedback: string;
      raw_feedback: string;
    }>(`
      WITH wm AS (
        SELECT
          coalesce(max(last_source_id) FILTER (WHERE source_name='sessions'), 0) AS s_id,
          coalesce(max(last_source_id) FILTER (WHERE source_name='feedback'), 0) AS f_id
        FROM analytics.refresh_state
      )
      SELECT
        (coalesce((SELECT sum(sessions) FROM analytics.daily_overview), 0)
          + (SELECT count(*) FROM public.sessions, wm WHERE id > wm.s_id))::text AS cold_sessions,
        (SELECT count(*)::text FROM public.sessions) AS raw_sessions,
        (coalesce((SELECT sum(feedback) FROM analytics.daily_overview), 0)
          + (SELECT count(*) FROM public.feedback, wm WHERE id > wm.f_id))::text AS cold_feedback,
        (SELECT count(*)::text FROM public.feedback) AS raw_feedback
    `);
    const pRow = sqlParity.rows[0];
    if (
      !approxEqual(Number(pRow.cold_sessions), Number(pRow.raw_sessions)) ||
      !approxEqual(Number(pRow.cold_feedback), Number(pRow.raw_feedback))
    ) {
      console.error(
        `[ERROR] Desfase de totales: sesiones frío=${pRow.cold_sessions} vs public=${pRow.raw_sessions}; feedback frío=${pRow.cold_feedback} vs public=${pRow.raw_feedback}`
      );
      failures += 1;
    } else {
      console.log(
        `  [OK] Paridad exacta verificada: sesiones=${pRow.cold_sessions}, feedback=${pRow.cold_feedback}`
      );
    }

    const sortedLatencies = [...latencies].sort((a, b) => a - b);
    const p50 = percentile(sortedLatencies, 50);
    const p95 = percentile(sortedLatencies, 95);
    const maxMs = sortedLatencies.at(-1) ?? 0;

    console.log("\n=== 6. Resumen de latencia sin caché (36 consultas de gráficas) ===");
    console.log(
      `  P50: ${p50.toFixed(1)} ms | P95: ${p95.toFixed(1)} ms | Máx: ${maxMs.toFixed(1)} ms`
    );

    if (failures > 0) {
      console.error(`\nVerificación finalizada con ${failures} error(es).`);
      process.exitCode = 1;
    } else {
      console.log("\nVerificación PoC superada: las 18 gráficas y /sesiones respondieron sin errores.");
    }
  } finally {
    await closePool();
  }
}

void main();
