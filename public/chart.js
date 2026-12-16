/**
 * Chart.js scatter chart for "Intelligence vs. monthly tokens".
 *
 * The caller supplies rows that are already tier variants (each with a resolved
 * `pricing`), so this module only deals with chart data and drawing. DOM
 * callouts such as the subtitle, quadrant/Pareto notes and the Best/Worst price
 * switch stay in app.js.
 */

import {
  colorFor,
  fmtTokensValue,
  isUnlimitedPricing,
  median,
  paretoFrontier,
  round,
  unlimitedXFor,
} from "./model.js";

/** Live Chart.js instances, keyed by canvas, so a re-render replaces, not stacks. */
const charts = new WeakMap();

const QUADRANT_FILL = "rgba(44, 147, 2, 0.07)";
const QUADRANT_BORDER = "rgba(44, 147, 2, 0.22)";
const PARETO_COLOR = "#334155";

/**
 * Shade the "most attractive" corner of the chart: above-median intelligence
 * and above-median usage. Drawn before the scales/datasets so gridlines and
 * points sit on top of the fill.
 */
const attractiveQuadrantPlugin = {
  id: "attractiveQuadrant",
  beforeDraw(chart) {
    const quadrant = chart.options.plugins.attractiveQuadrant;
    if (!quadrant || quadrant.x == null || quadrant.y == null) return;

    const { ctx, chartArea, scales } = chart;
    if (!chartArea) return;

    const xPixel = scales.x.getPixelForValue(quadrant.x);
    const yPixel = scales.y.getPixelForValue(quadrant.y);
    if (!Number.isFinite(xPixel) || !Number.isFinite(yPixel)) return;

    const left = Math.max(chartArea.left, Math.min(chartArea.right, xPixel));
    const bottom = Math.max(chartArea.top, Math.min(chartArea.bottom, yPixel));
    const width = chartArea.right - left;
    const height = bottom - chartArea.top;
    if (width <= 0 || height <= 0) return;

    ctx.save();
    ctx.fillStyle = QUADRANT_FILL;
    ctx.fillRect(left, chartArea.top, width, height);

    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = QUADRANT_BORDER;
    ctx.lineWidth = 1;
    ctx.moveTo(left, chartArea.top);
    ctx.lineTo(left, bottom);
    ctx.lineTo(chartArea.right, bottom);
    ctx.stroke();
    ctx.restore();
  },
};

/**
 * Dotted Pareto frontier through the non-dominated models. Drawn after the
 * quadrant fill (`beforeDraw`) and before the datasets, so the model dots stay
 * legible on top of the line.
 */
const paretoLinePlugin = {
  id: "paretoLine",
  beforeDatasetsDraw(chart) {
    const points = chart.options.plugins.paretoLine?.points ?? [];
    if (points.length < 2) return;

    const { ctx, scales } = chart;
    const pts = points.map((p) => ({
      x: scales.x.getPixelForValue(p.x),
      y: scales.y.getPixelForValue(p.y),
    }));
    if (pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;

    ctx.save();
    ctx.strokeStyle = PARETO_COLOR;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 3]);

    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
    ctx.restore();
  },
};

const tierConnectorPlugin = {
  id: "tierConnectors",
  beforeDatasetsDraw(chart) {
    const groups = chart.options.plugins.tierConnectors?.groups ?? [];
    if (!groups.length) return;

    const { ctx, scales } = chart;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.35;

    for (const group of groups) {
      const pts = group.points
        .map((p) => ({
          x: scales.x.getPixelForValue(p.x),
          y: scales.y.getPixelForValue(p.y),
        }))
        .sort((a, b) => a.x - b.x);
      if (pts.length < 2) continue;

      const first = pts[0];
      const last = pts[pts.length - 1];
      ctx.strokeStyle = group.color;

      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      ctx.lineTo(last.x, last.y);
      ctx.stroke();

      // Small caps so the connector reads as a range bar, not a trend line.
      ctx.beginPath();
      ctx.moveTo(first.x, first.y - 4);
      ctx.lineTo(first.x, first.y + 4);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(last.x, last.y - 4);
      ctx.lineTo(last.x, last.y + 4);
      ctx.stroke();
    }

    ctx.restore();
  },
};

/**
 * Prepare the scatter data and (re)draw the usage chart.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {Array} rows  tier variants with a resolved `pricing`
 * @param {object} opts
 * @param {string} opts.tierFilter  "cheap" | "both" | "expensive"
 * @param {boolean} opts.logX
 * @param {string} opts.paretoMode  "cheapest" | "highest"
 * @returns {{ paretoCount: number, canSwitch: boolean, hasQuadrant: boolean } | null}
 *   null when Chart.js is unavailable, so the caller can leave the notes hidden.
 */
export function drawUsageChart(canvas, rows, opts = {}) {
  if (typeof Chart === "undefined" || !canvas) return null;

  const points = rows.filter((m) => {
    const pricing = m.pricing;
    return (
      m.metrics.intelligence != null &&
      pricing != null &&
      (isUnlimitedPricing(pricing) || pricing.monthlyTokens > 0)
    );
  });

  const finiteTokens = points
    .map((m) => m.pricing)
    .filter((p) => !isUnlimitedPricing(p) && Number.isFinite(p.monthlyTokens))
    .map((p) => p.monthlyTokens);
  const hasUnlimited = points.some((m) => isUnlimitedPricing(m.pricing));
  const unlimitedX = hasUnlimited
    ? unlimitedXFor(finiteTokens, Boolean(opts.logX))
    : null;

  const intelligenceValues = points
    .map((m) => m.metrics.intelligence)
    .filter((v) => v != null);
  const quadrant =
    points.length >= 4 && finiteTokens.length > 0
      ? { x: median(finiteTokens), y: median(intelligenceValues) }
      : null;

  const usageOf = (m) => {
    const pricing = m.pricing;
    return isUnlimitedPricing(pricing) ? unlimitedX : pricing.monthlyTokens;
  };

  const groups = new Map();
  for (const m of points) {
    if (!groups.has(m.baseId)) groups.set(m.baseId, []);
    groups.get(m.baseId).push(m);
  }

  const connectors =
    opts.tierFilter === "both"
      ? [...groups.values()]
          .filter((g) => g.length > 1)
          .map((g) => ({
            color: colorFor(g[0].creator),
            points: g.map((m) => ({
              x: usageOf(m),
              y: m.metrics.intelligence,
            })),
          }))
      : [];

  const { paretoCount, canSwitch } = buildScatter(canvas, points, {
    xGetter: usageOf,
    yGetter: (m) => m.metrics.intelligence,
    xLabel: "Tokens / mo",
    yLabel: "Intelligence Index",
    logX: Boolean(opts.logX),
    hasUnlimited: Boolean(hasUnlimited),
    unlimitedMax: hasUnlimited ? unlimitedX : null,
    fmtX: (value, index, ticks) =>
      hasUnlimited && index === ticks.length - 1
        ? "∞"
        : fmtTokensValue(value),
    fmtY: (value) => value,
    connectors,
    quadrant,
    showTiers: opts.tierFilter === "both",
    paretoMode: opts.paretoMode,
  });

  return { paretoCount, canSwitch, hasQuadrant: Boolean(quadrant) };
}

function buildScatter(canvas, rows, opts = {}) {
  const { xGetter, yGetter, xLabel, yLabel, hasUnlimited, unlimitedMax } = opts;

  const points = rows
    .map((m) => {
      const pricing = m.pricing;
      return {
        x: xGetter(m),
        y: yGetter(m),
        label: m.name,
        creator: m.creator ?? "?",
        tier: m.tier,
        tokens: pricing?.monthlyTokens ?? null,
        unlimited: isUnlimitedPricing(pricing),
        baseId: m.baseId ?? m.id,
        multipleTiers: Boolean(m.multipleTiers),
        isCheapestTier: Boolean(m.isCheapestTier),
        mostExpensive: Boolean(opts.showTiers && m.multipleTiers && m.isMostExpensiveTier),
        hollow: Boolean(
          opts.showTiers &&
            m.multipleTiers &&
            m.isMostExpensiveTier &&
            !m.isCheapestTier,
        ),
      };
    })
    .filter((p) => p.x != null && p.y != null && (!opts.logX || p.x > 0));

  const byCreator = new Map();
  for (const p of points) {
    if (!byCreator.has(p.creator)) byCreator.set(p.creator, []);
    byCreator.get(p.creator).push(p);
  }

  const datasets = [...byCreator.entries()].map(([creator, pts]) => {
    const color = colorFor(creator);
    return {
      label: creator,
      data: pts,
      clip: false,
      backgroundColor: pts.map((p) => (p.hollow ? "#ffffff" : color)),
      borderColor: color,
      borderWidth: pts.map((p) => (p.hollow ? 2 : 0)),
      pointRadius: 5,
      pointHoverRadius: 7,
    };
  });

  // Non-dominated models: drawn by paretoLinePlugin between the quadrant fill
  // and the model dots, so it needs no dataset (and no legend/tooltip entry).
  // In the all-tiers view the line is priced at each model's highest tier by
  // default; the cheapest-tier line is offered when the two differ.
  const cheapPoints = opts.showTiers
    ? points.filter((p) => p.isCheapestTier || !p.multipleTiers)
    : points;
  const dearPoints = opts.showTiers
    ? points.filter((p) => p.mostExpensive || !p.multipleTiers)
    : points;

  const cheapestFrontier = paretoFrontier(cheapPoints);
  const dearestFrontier = paretoFrontier(dearPoints);
  const canSwitch =
    Boolean(opts.showTiers) &&
    (dearestFrontier.length !== cheapestFrontier.length ||
      dearestFrontier.some(
        (p, i) =>
          p.baseId !== cheapestFrontier[i].baseId ||
          p.x !== cheapestFrontier[i].x,
      ));

  const frontier =
    opts.paretoMode === "highest" ? dearestFrontier : cheapestFrontier;

  const previous = charts.get(canvas);
  if (previous) previous.destroy();
  charts.set(
    canvas,
    new Chart(canvas, {
      type: "scatter",
      data: { datasets },
      plugins: [attractiveQuadrantPlugin, paretoLinePlugin, tierConnectorPlugin],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        layout: { padding: { right: 6 } },
        plugins: {
          legend: {
            display: true,
            position: "bottom",
            labels: {
              boxWidth: 9,
              boxHeight: 9,
              usePointStyle: true,
              padding: 10,
              font: { size: 11 },
            },
          },
          tierConnectors: { groups: opts.connectors ?? [] },
          attractiveQuadrant: opts.quadrant ?? null,
          paretoLine: { points: frontier },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const point = ctx.raw;
                const tier = point.tier ? ` [${point.tier}]` : "";
                const usage = point.unlimited
                  ? "Unlimited usage"
                  : point.tokens != null
                    ? `${fmtTokensValue(point.tokens).replace(/([MB])$/, "$1 tok")}/mo`
                    : null;
                const intelligence = opts.fmtY ? opts.fmtY(point.y) : round(point.y);
                return `${point.label}${tier}: Intelligence ${intelligence}${
                  usage ? ` · ${usage}` : ""
                }`;
              },
            },
          },
        },
        scales: {
          x: {
            title: { display: true, text: xLabel },
            grid: { color: "#eef0f3" },
            ...(hasUnlimited && unlimitedMax != null ? { max: unlimitedMax } : {}),
            // Guarantee a final tick for the pinned ∞ point even when the
            // generated ticks stop short of the axis maximum (e.g. log scale).
            afterBuildTicks: (axis) => {
              if (!hasUnlimited || !Number.isFinite(axis.max)) return;
              const last = axis.ticks[axis.ticks.length - 1];
              if (!last || last.value < axis.max) {
                axis.ticks.push({ value: axis.max, major: true });
              } else {
                last.major = true;
              }
            },
            ticks: {
              callback: (value, index, ticks) =>
                opts.fmtX ? opts.fmtX(value, index, ticks) : value,
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 8,
              padding: 6,
            },
            ...(opts.logX
              ? {
                  type: "logarithmic",
                  grace: hasUnlimited ? 0 : "8%",
                }
              : { beginAtZero: true }),
          },
          y: {
            title: { display: true, text: yLabel },
            grid: { color: "#eef0f3" },
            ticks: {
              callback: (value) => (opts.fmtY ? opts.fmtY(value) : value),
            },
          },
        },
      },
    }),
  );

  return { paretoCount: frontier.length, canSwitch };
}
