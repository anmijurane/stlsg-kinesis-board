import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHARTS,
  getChart,
  sourceFor,
  type Metadata,
  type Filters,
} from "../src/lib/analytics/registry";
import {
  defaultsFor,
  hotCommentStartDate,
  readFilters,
  validateFilters,
  writeFilters,
} from "../src/lib/analytics/filters";
import { classifyComment } from "../src/lib/analytics/comments";

const metadata: Metadata = {
  dates: {
    traffic: ["2026-05-01", "2026-05-20", "2026-06-15", "2026-06-18"],
    sessions: ["2026-05-01", "2026-05-20", "2026-06-15", "2026-06-18"],
    page_views: ["2026-05-01", "2026-05-20", "2026-06-15", "2026-06-18"],
    events: ["2026-05-01", "2026-05-20", "2026-06-15", "2026-06-18"],
    feedback: ["2026-01-11", "2026-05-10", "2026-06-05", "2026-06-18"],
    routine_feedback: ["2026-06-15", "2026-06-16", "2026-06-18"],
  },
  dimensions: {
    cities: [{ value: "CDMX", label: "CDMX" }],
    clubs: [{ value: "club1", label: "Sede 1" }],
    routines: [{ value: "adaptation", label: "Adaptación" }],
    levels: [{ value: "1", label: "Nivel 1" }],
    days: [{ value: "1", label: "Día 1" }],
    exercises: [{ value: "ex1", label: "Sentadilla" }],
    muscles: [{ value: "Pierna", label: "Pierna" }],
    zones: [{ value: "Tren inferior", label: "Tren inferior" }],
    events: [{ value: "exercise_view", label: "Consulta de ejercicio" }],
    systems: [{ value: "Android", label: "Android" }],
    emojis: [
      { value: "happy", label: "Satisfecho" },
      { value: "neutral", label: "Neutral" },
      { value: "sad", label: "Insatisfecho" },
    ],
    ratings: [
      { value: "liked", label: "Me gusta" },
      { value: "disliked", label: "No me gusta" },
    ],
    categories: [
      { value: "technical", label: "Problemas técnicos" },
      { value: "execution", label: "Dudas de ejecución" },
      { value: "suggestion", label: "Sugerencias" },
      { value: "other", label: "Otros / sin clasificar" },
    ],
  },
};

const traffic = getChart("trafico")!;

test("el periodo inicial termina en el último día de BD, no en hoy", () => {
  const f = defaultsFor(traffic, metadata);
  assert.equal(f.from, "2026-05-20");
  assert.equal(f.to, "2026-06-18");
});

test("la ventana caliente de comentarios se ancla al último día registrado en feedback", () => {
  assert.equal(hotCommentStartDate(metadata.dates.feedback), "2026-05-20");
  assert.equal(hotCommentStartDate([]), undefined);
});

test("rechaza fechas futuras, días ausentes, rangos inversos y SQL por URL", () => {
  for (const input of [
    { from: "2026-06-19" },
    { from: "2026-06-17" },
    { from: "2026-06-18", to: "2026-05-20" },
    { from: "2026-05-20';SELECT 1--" },
    { sql: "SELECT 1" },
  ] as Filters[]) {
    assert.throws(() => validateFilters(traffic, metadata, input));
  }
});

test("los valores iniciales y variantes críticas de las 18 gráficas son válidos", () => {
  assert.equal(CHARTS.length, 18);
  for (const chart of CHARTS) {
    const initial = defaultsFor(chart, metadata);
    assert.doesNotThrow(() => validateFilters(chart, metadata, initial));
    assert.ok(initial.from && initial.to, `Faltan fechas iniciales en ${chart.id}`);
  }

  assert.doesNotThrow(() =>
    validateFilters(getChart("compromiso")!, metadata, {
      from: "2026-05-01",
      to: "2026-06-18",
      routine: "adaptation",
      metric: "bounce",
    })
  );
  assert.doesNotThrow(() =>
    validateFilters(getChart("embudo")!, metadata, {
      from: "2026-05-01",
      to: "2026-06-18",
      routine: "adaptation",
      level: "1",
      feedbackType: "routine",
      selection: "3",
    })
  );
  assert.doesNotThrow(() =>
    validateFilters(getChart("ultimo-paso")!, metadata, {
      from: "2026-05-01",
      to: "2026-06-18",
      routine: "adaptation",
      grouping: "exercise",
    })
  );
  assert.doesNotThrow(() =>
    validateFilters(getChart("comentarios")!, metadata, {
      from: "2026-01-11",
      to: "2026-05-10",
      category: "technical",
      search: "video",
      page: "1",
    })
  );
});

test("las selecciones múltiples solo admiten identificadores del catálogo", () => {
  assert.equal(validateFilters(traffic, metadata, { city: "CDMX", club: "club1" }).city, "CDMX");
  assert.throws(() => validateFilters(traffic, metadata, { city: "Ciudad inventada" }));
});

test("la fuente de fechas cambia al comparar feedback directo de rutina o satisfacción por sede", () => {
  const chart = getChart("satisfaccion-rutinas-sedes")!;
  const f = defaultsFor(chart, metadata, { mode: "routine" });
  assert.equal(sourceFor(chart, f), "routine_feedback");
  assert.equal(f.from, "2026-06-15");
  assert.throws(() => validateFilters(chart, metadata, { ...f, to: "2026-06-17" }));

  const clubsChart = getChart("sedes")!;
  const s = defaultsFor(clubsChart, metadata, { metric: "satisfaction" });
  assert.equal(sourceFor(clubsChart, s), "feedback");
  assert.equal(s.from, "2026-06-05");
});

test("reescribir un filtro conserva el estado de las demás gráficas y permite ida y vuelta", () => {
  const params = new URLSearchParams("horarios.hourMin=9&trafico.series=all");
  const result = writeFilters(params, traffic, {
    series: "sessions",
    from: "2026-05-20",
    to: "2026-06-18",
  });
  assert.equal(result.get("horarios.hourMin"), "9");
  assert.deepEqual(readFilters(traffic, result), {
    from: "2026-05-20",
    to: "2026-06-18",
    series: "sessions",
  });
});

test("rechaza horas fraccionarias, duración inversa y paginación inválida", () => {
  assert.throws(() => validateFilters(getChart("horarios")!, metadata, { hourMin: "1.5" }));
  assert.throws(() =>
    validateFilters(getChart("horarios")!, metadata, { hourMin: "22", hourMax: "8" })
  );
  assert.throws(() =>
    validateFilters(getChart("compromiso")!, metadata, { durationMin: "10", durationMax: "2" })
  );
  assert.throws(() => validateFilters(getChart("comentarios")!, metadata, { page: "-1" }));
});

test("la clasificación da prioridad a problemas técnicos sobre ejecución y sugerencias", () => {
  assert.equal(classifyComment("No carga el video, sugiero agregar instrucciones"), "technical");
  assert.equal(classifyComment("¿Cómo hacer el movimiento? Me gustaría una explicación"), "execution");
  assert.equal(classifyComment("Sugiero agregar otra rutina"), "suggestion");
  assert.equal(classifyComment("Todo bien"), "other");
});

test("sin fechas, los valores iniciales no inventan un intervalo", () => {
  const f = defaultsFor(traffic, { dates: {}, dimensions: {} });
  assert.equal(f.from, undefined);
  assert.equal(f.to, undefined);
});
