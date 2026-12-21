import { record } from "./values.ts";

const text = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";
const number = (value: unknown) => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
const list = (value: unknown) => Array.isArray(value) ? value : [];

type Series = { key: string; label: string };
type Row = { label: string; values: (number | undefined)[] };

function normalize(input: unknown) {
  const chart = record(input);
  const meta = record(chart.meta);
  const type = text(chart.chartType ?? chart.type).toLowerCase();
  const mode = type.includes("pie") || type.includes("donut") ? "pie" :
    type.includes("bar") || type.includes("column") ? "bar" : type.includes("line") || type.includes("area") ? "line" : undefined;
  if (!mode) return;
  const data = list(chart.data ?? chart.values).slice(0, 500).map(record);
  const [first] = data;
  if (!first) return;
  const labelKey = text(chart.xKey ?? chart.nameKey ?? chart.labelKey ?? chart.categoryKey) ||
    Object.keys(first).find((key) => typeof first[key] === "string" && number(first[key]) === undefined) || "label";
  const entries = list(chart.series).map(record);
  const inferred = text(chart.dataKey ?? chart.valueKey ?? chart.yKey) ||
    Object.keys(first).find((key) => key !== labelKey && number(first[key]) !== undefined);
  const series: Series[] = (entries.length ? entries : inferred ? [{ dataKey: inferred }] : []).slice(0, 24).flatMap((item) => {
    const key = text(item.dataKey ?? item.key);
    return key ? [{ key, label: text(item.label ?? item.name) || key }] : [];
  });
  if (!series.length) return;
  const rows: Row[] = data.map((row, index) => ({
    label: text(row[labelKey] ?? row.name ?? row.label) || String(index + 1),
    values: series.map(({ key }) => number(row[key])),
  }));
  if (!rows.some((row) => row.values.some((value) => value !== undefined))) return;
  return { mode, series, rows, title: text(meta.title ?? chart.title), description: text(meta.description ?? chart.description),
    xTitle: text(chart.xAxisLabel ?? chart.xLabel ?? record(chart.xAxis).label),
    yTitle: text(chart.yAxisLabel ?? chart.yLabel ?? record(chart.yAxis).label ?? entries[0]?.axisLabel),
    footer: text(meta.footer) };
}

function chartText({ mode, series, rows, title, description, xTitle, yTitle, footer }: NonNullable<ReturnType<typeof normalize>>) {
  const visibleSeries = mode === "pie" ? series.slice(0, 1) : series;
  return { headings: title, text: [title, description, xTitle, yTitle, footer, ...visibleSeries.map((s) => s.label),
    ...rows.map((row) => row.label)].filter(Boolean).join(" ") };
}

export function chartSearch(input: unknown) {
  const chart = normalize(input);
  if (chart) return chartText(chart);
}
