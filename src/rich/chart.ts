import { escapeHtml as h } from "../templates/html.ts";
import { color } from "./layout.ts";
import { record } from "./values.ts";

const hues = ["#3b82f6", "#d97706", "#0d9488", "#a855f7", "#e05270", "#64748b", "#6a9b19", "#ca7043"];
const text = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";
const number = (value: unknown) => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
const list = (value: unknown) => Array.isArray(value) ? value : [];
const numText = (value: number) => String(Number(value.toPrecision(5)));

type Series = { key: string; label: string; suffix: string; prefix: string; paint: string };
type Row = { label: string; values: (number | undefined)[]; paint?: string };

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
  const series: Series[] = (entries.length ? entries : inferred ? [{ dataKey: inferred }] : []).slice(0, 24).flatMap((item, i) => {
    const key = text(item.dataKey ?? item.key);
    return key ? [{ key, label: text(item.label ?? item.name) || key, suffix: text(item.valueSuffix ?? item.unit ?? chart.valueSuffix),
      prefix: text(item.valuePrefix), paint: color(item.color) ?? hues[i % hues.length] }] : [];
  });
  if (!series.length) return;
  const rows: Row[] = data.map((row, index) => ({
    label: text(row[labelKey] ?? row.name ?? row.label) || String(index + 1),
    values: series.map(({ key }) => number(row[key])),
    paint: color(row.color ?? row.fill),
  }));
  if (!rows.some((row) => row.values.some((value) => value !== undefined))) return;
  return { chart, meta, mode, series, rows, title: text(meta.title ?? chart.title), description: text(meta.description ?? chart.description),
    xTitle: text(chart.xAxisLabel ?? chart.xLabel ?? record(chart.xAxis).label),
    yTitle: text(chart.yAxisLabel ?? chart.yLabel ?? record(chart.yAxis).label ?? entries[0]?.axisLabel),
    footer: text(meta.footer),
    suffix: text(chart.yAxisSuffix ?? chart.unit ?? record(chart.yAxis).unit) };
}

const W = 640;
const colorMark = (paint: string) => `<span class="rich-chart-swatch" style="background-color:${h(paint)}" aria-hidden="true"></span>`;
const svgText = (x: number, y: number, label: string, anchor = "middle", content = "") =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}"${content}>${h(label)}</text>`;
const svgLine = (x1: number, y1: number, x2: number, y2: number, classes: string) =>
  `<line class="${classes}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
const point = (x: number, y: number) => `${x.toFixed(2)} ${y.toFixed(2)}`;

const pointLabel = (row: Row, series: Series, value: number) =>
  `${row.label} · ${series.label} · ${series.prefix}${numText(value)}${series.suffix}`;

function pie(rows: Row[], series: Series) {
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.values[0] ?? 0), 0);
  let angle = -Math.PI / 2;
  const radius = 106;
  const center = [W / 2, 125];
  const coordinate = (radians: number) => point(center[0] + radius * Math.cos(radians), center[1] + radius * Math.sin(radians));
  const legend: string[] = [];
  const graphic = total ? rows.map((row, i) => {
    const value = row.values[0] ?? 0;
    const paint = row.paint ?? hues[i % hues.length];
    if (value <= 0) return "";
    legend.push(`<li>${colorMark(paint)}${h(row.label)}</li>`);
    const tip = `<title>${h(pointLabel(row, series, value))}</title>`;
    if (value === total) return `<circle cx="${center[0]}" cy="${center[1]}" r="${radius}" fill="${h(paint)}">${tip}</circle>`;
    const delta = value / total * 2 * Math.PI;
    const path = `M ${point(center[0], center[1])} L ${coordinate(angle)} A ${radius} ${radius} 0 ${delta > Math.PI ? 1 : 0} 1 ${coordinate(angle + delta)} Z`;
    angle += delta;
    return `<path d="${path}" fill="${h(paint)}" class="rich-chart-slice">${tip}</path>`;
  }).join("") : "";
  return { graphic, legend: legend.join(""), height: 250 };
}

function cartesian(normalized: NonNullable<ReturnType<typeof normalize>>) {
  const { chart, mode, series, rows, xTitle, yTitle, suffix } = normalized;
  const height = 300, left = 66, right = W - 28, top = 22, bottom = height - 56;
  const axis = record(chart.yAxis);
  const values = rows.flatMap((row) => row.values).filter((value): value is number => value !== undefined);
  const rawMin = number(chart.yAxisMin ?? axis.min) ?? Math.min(0, ...values);
  const rawMax = number(chart.yAxisMax ?? axis.max) ?? Math.max(0, ...values);
  const min = Math.min(rawMin, rawMax), max = Math.max(rawMax, rawMin + (rawMin === rawMax ? 1 : 0));
  const span = max - min || 1;
  const y = (n: number) => bottom - (n - min) / span * (bottom - top);
  const band = (right - left) / rows.length;
  const x = (i: number) => mode === "bar" ? left + (i + .5) * band :
    left + (rows.length === 1 ? .5 : i / (rows.length - 1)) * (right - left);

  const axes = Array.from({ length: 5 }, (_, i) => {
    const value = min + i * span / 4;
    return svgLine(left, y(value), right, y(value), "rich-chart-gridline") +
      svgText(left - 8, y(value) + 4, numText(value) + suffix, "end");
  }).join("") + svgLine(left, top, left, bottom, "rich-chart-axis") + svgLine(left, bottom, right, bottom, "rich-chart-axis");
  const labels = rows.map((row, i) => i % Math.max(1, Math.ceil(rows.length / 8)) === 0
    ? svgText(x(i), bottom + 18, row.label.length > 16 ? row.label.slice(0, 15) + "…" : row.label) : "").join("") +
    (xTitle ? svgText((left + right) / 2, height - 7, xTitle) : "") +
    (yTitle ? svgText(12, (top + bottom) / 2, yTitle, "middle", ` transform="rotate(-90,12,${(top + bottom) / 2})"`) : "");

  const marks = series.map((dataset, index) => {
    const paint = h(dataset.paint);
    const width = Math.min(38, band * .78 / series.length);
    const zero = y(Math.max(min, Math.min(max, 0)));
    let path = "";
    let starts = true;
    const points = rows.map((row, i) => {
      const value = row.values[index];
      if (value === undefined) { starts = true; return ""; }
      const px = x(i), py = y(Math.min(max, Math.max(min, value)));
      const tip = `<title>${h(pointLabel(row, dataset, value))}</title>`;
      if (mode === "bar") return `<rect x="${px + (index - series.length / 2) * width}" y="${Math.min(py, zero)}" width="${Math.max(.6, width - 1)}" height="${Math.max(.5, Math.abs(py - zero))}" fill="${paint}">${tip}</rect>`;
      path += (starts ? "M " : " L ") + point(px, py);
      starts = false;
      return `<circle cx="${px}" cy="${py}" r="3" fill="${paint}">${tip}</circle>`;
    }).join("");
    return (mode === "line" ? `<path d="${path}" fill="none" stroke="${paint}" stroke-width="2.5"/>` : "") + points;
  }).join("");

  const annotations = list(chart.annotations ?? chart.referenceLines).slice(0, 30).map((entry) => {
    const a = record(entry);
    const value = number(a.y ?? a.value);
    const index = a.x === undefined ? -1 : rows.findIndex((row) => row.label === text(a.x));
    const label = text(a.label ?? a.text);
    if (value !== undefined && value >= min && value <= max) {
      return svgLine(left, y(value), right, y(value), "rich-chart-annotation") + svgText(right - 4, y(value) - 4, label, "end");
    }
    if (index >= 0) return svgLine(x(index), top, x(index), bottom, "rich-chart-annotation") + svgText(x(index), top - 4, label);
    return "";
  }).join("");

  const legend = series.map(({ label, paint }) => `<li>${colorMark(paint)}${h(label)}</li>`).join("");
  return { graphic: axes + marks + annotations + labels, height, legend };
}

function horizontal({ rows, series, xTitle, yTitle, suffix }: NonNullable<ReturnType<typeof normalize>>) {
  const height = Math.max(160, Math.min(720, rows.length * 32 + 60));
  const left = 135, right = W - 28, top = 12, bottom = height - 42;
  const values = rows.flatMap((row) => row.values).filter((value): value is number => value !== undefined);
  const min = Math.min(0, ...values), max = Math.max(0, ...values);
  const x = (n: number) => left + (n - min) / (max - min || 1) * (right - left);
  const band = (bottom - top) / rows.length;
  const axes = Array.from({ length: 5 }, (_, i) => {
    const value = min + (max - min) * i / 4;
    return svgLine(x(value), top, x(value), bottom, "rich-chart-gridline") +
      svgText(x(value), bottom + 16, numText(value) + suffix);
  }).join("");
  const marks = rows.map((row, i) => {
    const y = top + (i + .5) * band;
    const bars = row.values.map((value, index) => {
      if (value === undefined) return "";
      const width = band * .76 / series.length;
      return `<rect x="${Math.min(x(0), x(value))}" y="${y + (index - series.length / 2) * width}" width="${Math.max(.5, Math.abs(x(value) - x(0)))}" height="${Math.max(.6, width - 1)}" fill="${h(series[index].paint)}"><title>${h(pointLabel(row, series[index], value))}</title></rect>`;
    }).join("");
    const label = row.label.length > 19 ? row.label.slice(0, 18) + "…" : row.label;
    return bars + (band >= 9 ? svgText(left - 7, y + 4, label, "end") : "");
  }).join("");
  const caption = (xTitle ? svgText((left + right) / 2, height - 5, xTitle) : "") +
    (yTitle ? svgText(10, (top + bottom) / 2, yTitle, "middle", ` transform="rotate(-90,10,${(top + bottom) / 2})"`) : "");
  return { graphic: axes + marks + caption, height,
    legend: series.map(({ label, paint }) => `<li>${colorMark(paint)}${h(label)}</li>`).join("") };
}

export function renderChart(input: unknown, labels: { data: string; chart: string }) {
  const chart = normalize(input);
  if (!chart) return;
  const { mode, series, rows, title, description, xTitle, yTitle, footer } = chart;
  const { graphic, legend, height } = mode === "pie" ? pie(rows, series[0]) :
    mode === "bar" && /^(?:horizontal|row)$/i.test(text(chart.chart.layout)) ? horizontal(chart) : cartesian(chart);
  const visibleSeries = mode === "pie" ? series.slice(0, 1) : series;
  const table = `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">${h(xTitle || labels.data)}</th>${visibleSeries.map((s) =>
    `<th scope="col">${h(s.label)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) =>
    `<tr><th scope="row">${h(row.label)}</th>${visibleSeries.map((s, i) =>
      `<td>${row.values[i] === undefined ? "—" : h(s.prefix + numText(row.values[i]!) + s.suffix)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  const svg = `<svg class="rich-chart-graphic" viewBox="0 0 ${W} ${height}" role="img" aria-label="${h(title || labels.chart)}">${graphic}</svg>`;
  const html = `<figure class="rich-chart">${title || description ? `<figcaption>${title ? `<strong>${h(title)}</strong>` : ""}${description ? `<p>${h(description)}</p>` : ""}</figcaption>` : ""}
    ${svg}${legend ? `<ul class="rich-chart-legend">${legend}</ul>` : ""}
    <details><summary data-i18n="chartData">${h(labels.data)}</summary>${table}</details>${footer ? `<p class="rich-caption">${h(footer)}</p>` : ""}</figure>`;
  return { html, ...chartText(chart) };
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
