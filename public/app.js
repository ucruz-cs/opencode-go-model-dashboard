/**
 * Page shell: owns the dashboard state, fetches /api/dashboard, and renders the
 * banner, cards, table, legend, chart and unmatched panel. Tier/pricing/format
 * helpers live in model.js; the Chart.js drawing lives in chart.js.
 */

import {
  badge,
  colorFor,
  escapeHtml,
  fmt,
  fmtBlended,
  fmtTokens,
  intelligenceBarPercent,
  intelligenceRange,
  pickAllRounder,
  promoBadge,
  refreshCreatorColors,
  resolveColumnWidths,
  sortRows,
  tierVariants,
  tokenBarPercent,
  tokenRange,
  variantLabel,
} from "./model.js";
import { drawUsageChart } from "./chart.js";

let dashboard = null;
let sortKey = "intelligence";
let sortDir = "desc";
let plan = "go"; // "go" | "plus" | "teams"
const PLAN_LABELS = { go: "Go", plus: "Go Plus", teams: "Go Teams" };
/** Base column shares, minimum widths and optional pixel caps for the table. */
const TABLE_COLUMNS = [
  { cls: "col-model", share: 21, min: 330 },
  { cls: "col-creator", share: 8, min: 110, cap: 128 },
  { cls: "col-intelligence", share: 12, min: 150, cap: 180 },
  { cls: "col-engineering", share: 9, min: 130, cap: 136 },
  { cls: "col-blended", share: 12, min: 165, cap: 170 },
  { cls: "col-tokens", share: 21, min: 200 },
  { cls: "col-retention", share: 11, min: 120, cap: 128 },
  { cls: "col-source", share: 6, min: 65, cap: 72 },
];
const TABLE_MIN_WIDTH = TABLE_COLUMNS.reduce(
  (sum, column) => sum + column.min,
  0,
);
let privacyFilter = "all"; // "all" | "notraining" | "zdr"
let tierFilter = "cheap"; // "cheap" | "both" | "expensive"
let logX = true; // usage (tokens/mo) axis scale
let paretoMode = "cheapest"; // "cheapest" | "highest" — which tier prices the Pareto line
let currentVariants = [];
/** Text of the banner the user dismissed for this page load; a reload resets it. */
let dismissedBanner = null;

/** Days after which cached benchmark data is flagged as stale in the banner. */
const STALE_AFTER_DAYS = 7;

function el(id) {
  return document.getElementById(id);
}

async function loadData(force = false) {
  const btn = el("refresh");
  btn.disabled = true;
  btn.textContent = force ? "Refreshing…" : "Loading…";
  try {
    const res = await fetch(force ? "/api/refresh" : "/api/dashboard", {
      method: force ? "POST" : "GET",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    dashboard = await res.json();
    render();
  } catch (err) {
    showBanner(`Failed to load data: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh";
  }
}

function showBanner(text, isError = false) {
  const b = el("banner");
  el("banner-text").textContent = text;
  b.classList.toggle("error", isError);
  b.hidden = false;
}

function renderBanner() {
  const problems = [];
  if (!dashboard.aaConfigured) {
    problems.push(
      "Artificial Analysis API key is not configured. Add AA_API_KEY to .env and restart.",
    );
  }
  for (const w of dashboard.warnings ?? []) problems.push(w);
  const ageMs = dashboard.aaFetchedAt
    ? Date.now() - Date.parse(dashboard.aaFetchedAt)
    : NaN;
  if (Number.isFinite(ageMs) && ageMs > STALE_AFTER_DAYS * 86_400_000) {
    const days = Math.floor(ageMs / 86_400_000);
    problems.push(`Benchmark data is ${days} days old — press Refresh to update.`);
  }
  const text = problems.join(" ");
  if (!text || text === dismissedBanner) el("banner").hidden = true;
  else showBanner(text, !dashboard.aaConfigured);
}

function renderTimestamps() {
  const stamp = (iso) =>
    iso
      ? new Date(iso).toLocaleString(undefined, {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "–";
  el("updated-pricing").textContent = `Pricing ${stamp(dashboard.goDocsFetchedAt)}`;
  el("updated-benchmarks").textContent = `Benchmarks ${stamp(dashboard.aaFetchedAt)}`;
}

/** Mirror the server-owned index version into the table tooltip. */
function renderIndexVersion() {
  const indexVersion = dashboard.aaIndexVersion;
  if (!indexVersion) return;
  const versionLabel = el("aa-index-version");
  if (versionLabel) versionLabel.textContent = `v${indexVersion}`;
}

function renderStats(models, variants, unmatched) {
  // Everything on the page is scoped to the plan + privacy filters.
  el("models-label").textContent = `Chat models in ${PLAN_LABELS[plan] ?? "Go"}`;
  const totalGo = models.length + unmatched.length;
  const withBenchmarks = models.filter((m) => m.metrics.intelligence != null).length;
  const pending = models.length - withBenchmarks;
  el("stat-total").textContent = totalGo;
  el("stat-with").textContent = withBenchmarks;
  el("stat-pending").textContent = pending;
  el("stat-unmatched").textContent = unmatched.length;
  el("stat-meter").style.width = `${totalGo ? (withBenchmarks / totalGo) * 100 : 0}%`;
  el("stat-meter-partial").style.width = `${totalGo ? (pending / totalGo) * 100 : 0}%`;

  const bestValue = [...variants]
    .filter((m) => {
      const p = m.pricing;
      return p && !p.unlimited && p.monthlyTokens != null;
    })
    .sort((a, b) => b.pricing.monthlyTokens - a.pricing.monthlyTokens)[0];
  const smartest = [...models]
    .filter((m) => m.metrics.intelligence != null)
    .sort((a, b) => b.metrics.intelligence - a.metrics.intelligence)[0];

  // All-rounder: harmonic mean of range-normalised intelligence and
  // range-normalised log tokens/month, relative to the current view.
  const allRounder = pickAllRounder(variants);

  el("stat-value").textContent = bestValue
    ? `${fmtTokens(bestValue.pricing)} · ${variantLabel(bestValue)}`
    : "–";
  el("stat-smartest").textContent = smartest
    ? `${fmt.num(smartest.metrics.intelligence)} · ${smartest.name}`
    : "–";
  el("stat-intel-token").textContent = allRounder
    ? `${allRounder.score.toFixed(2)} · ${variantLabel(allRounder.model)}`
    : "–";
}

/** Only meaningful when tier variants are being shown side by side. */
function renderVariantNote(models, variants) {
  const variantNote = el("variant-note");
  if (tierFilter === "both" && variants.length > models.length) {
    variantNote.textContent = `${variants.length} price variants across ${models.length} matched models`;
    variantNote.hidden = false;
  } else {
    variantNote.textContent = "";
    variantNote.hidden = true;
  }
}

function renderCoverage() {
  const indexVersion = dashboard.aaIndexVersion;
  const matched = dashboard.models.length;
  const scored = dashboard.models.filter((m) => m.metrics.intelligence != null).length;
  const coverage = el("coverage-note");
  if (matched > scored) {
    const indexName = indexVersion
      ? `Intelligence Index v${indexVersion}`
      : "Intelligence Index";
    coverage.textContent = `${matched - scored} of ${matched} matched models have no ${indexName} score yet — Artificial Analysis is still backfilling the current index.`;
    coverage.hidden = false;
  } else {
    coverage.textContent = "";
    coverage.hidden = true;
  }
}

function render() {
  if (!dashboard) return;

  renderBanner();
  renderTimestamps();
  renderIndexVersion();

  const models = filteredModels();
  const variants = models.flatMap((model) =>
    tierVariants(model, { plan, tierFilter }),
  );
  currentVariants = variants;
  const unmatched = filteredUnmatched();
  const intelligenceScale = intelligenceRange(variants);
  const tokensScale = tokenRange(variants);

  // Colour palette is built from the full set so colours stay stable when the
  // privacy filter changes; the legend only lists creators that are visible.
  refreshCreatorColors(dashboard.models);

  renderStats(models, variants, unmatched);
  renderVariantNote(models, variants);
  renderTable(variants, intelligenceScale, tokensScale);
  renderLegend(models);
  renderCharts(variants);
  renderUnmatched(unmatched);
  renderCoverage();
}

/** Whether a model passes the current privacy filter. */
function passesPrivacy(privacy) {
  if (privacyFilter === "all") return true;
  if (!privacy) return false;
  if (privacyFilter === "zdr") return privacy.group === "zdr";
  // "notraining": everything except models whose prompts may be used for training.
  return privacy.group !== "contributor";
}

function filteredModels() {
  return dashboard.models.filter((m) => passesPrivacy(m.privacy));
}

function filteredUnmatched() {
  return (dashboard.unmatched ?? []).filter((m) => passesPrivacy(m.privacy));
}

/** Model name cell: name with tier/variant/mapped/bonus badges, plus the id. */
function modelNameCell(m) {
  const badges = [
    m.tier ? badge(m.tier, { variant: "tier" }) : "",
    m.variant ? badge(m.variant) : "",
    m.viaOverride
      ? badge("mapped", { variant: "warn", title: m.note ?? "manual mapping" })
      : "",
    promoBadge(m),
  ].join("");
  return `<div class="model-name">${escapeHtml(m.name)}${badges}</div>
    <div class="model-id">${escapeHtml(m.id)}</div>`;
}

function creatorCell(m) {
  return `<span class="dot" style="background:${colorFor(
    m.creator,
  )}"></span>${escapeHtml(m.creator ?? "–")}`;
}

function renderTable(
  rows = currentVariants,
  intelligenceScale = intelligenceRange(rows),
  tokensScale = tokenRange(rows),
) {
  const tbody = el("table").querySelector("tbody");
  tbody.innerHTML = "";

  for (const m of sortRows(rows, { key: sortKey, dir: sortDir })) {
    const tr = document.createElement("tr");
    const p = m.pricing;
    tr.innerHTML = `
      <td>${modelNameCell(m)}</td>
      <td>${creatorCell(m)}</td>
      <td class="num">${scoreCell(m.metrics.intelligence, intelligenceScale)}</td>
      <td class="num">${fmt.num(m.metrics.engineering)}</td>
      <td class="num">${fmtBlended(p)}</td>
      <td class="num">${tokensCell(p, tokensScale)}</td>
      <td>${zdrCell(m.privacy)}</td>
      <td><a href="${m.url}" target="_blank" rel="noopener">AA ↗</a></td>
    `;
    tbody.appendChild(tr);
  }
}

/** Tokens/month cell with a bar scaled from the lowest to highest view value. */
function tokensCell(pricing, range) {
  const label = fmtTokens(pricing);
  if (pricing?.unlimited) return meterCell(label, 100);
  const pct = tokenBarPercent(pricing, range);
  if (pct == null) return plainCell(label);
  return meterCell(label, pct);
}

/** Right-aligned plain value cell for non-bar values such as ∞ and –. */
function plainCell(label) {
  return `<span class="bar-plain">${label}</span>`;
}

/** Shared full-width meter with the value rendered inside the bar. */
function meterCell(label, pct) {
  const width = Math.max(0, Math.min(100, pct));
  return `<div class="bar-wrap"><span class="bar-track">
    <span class="bar" style="width:${width}%"></span>
    <span class="bar-label">${label}</span>
  </span></div>`;
}

function scoreCell(value, range) {
  const pct = intelligenceBarPercent(value, range);
  if (pct == null) return plainCell("–");
  return meterCell(value.toFixed(1), pct);
}

/**
 * Privacy badge. Three groups:
 *  - zdr:         0-day retention, not used for training
 *  - retained:    retained (e.g. 30 days), not used for training
 *  - contributor: prompts may be used for training
 */
function zdrCell(privacy) {
  if (!privacy) return '<span class="muted">–</span>';
  const detail = `${privacy.training} · ${privacy.retention}${
    privacy.note ? ` — ${privacy.note}` : ""
  }`;

  let cls = "zdr-unknown";
  let label = privacy.retention ?? "–";
  if (privacy.group === "zdr") {
    cls = "zdr-zdr";
    label = "ZDR";
  } else if (privacy.group === "contributor") {
    cls = "zdr-contributor";
    label = "Contrib";
  } else if (privacy.group === "retained") {
    cls = "zdr-retained";
    label = String(privacy.retention).replace(/\s*days?/i, "d");
  }

  return `<span class="zdr ${cls}" title="${escapeHtml(detail)}">${escapeHtml(label)}</span>`;
}

function renderCharts(rows) {
  const sub = el("chart-sub");
  if (sub) {
    sub.textContent =
      tierFilter === "both"
        ? "Each dot is a price tier — dashed lines connect tiers of the same model; hollow markers are the highest-priced tier."
        : `Showing the ${
            tierFilter === "expensive" ? "highest-priced" : "lowest-priced"
          } tier of each model.`;
  }

  const result = drawUsageChart(el("chart-usage"), rows, {
    tierFilter,
    logX,
    paretoMode,
  });

  const quadrantNote = el("chart-quadrant-note");
  if (quadrantNote) quadrantNote.hidden = !result?.hasQuadrant;

  const paretoNote = el("chart-pareto-note");
  if (paretoNote) paretoNote.hidden = (result?.paretoCount ?? 0) < 2;

  const pricingSwitch = el("pareto-pricing-group");
  if (pricingSwitch) pricingSwitch.hidden = !result?.canSwitch;
}

/** Colour key for the Creator column dots and the scatter chart. */
function renderLegend(models) {
  const container = el("creator-legend");
  if (!container) return;
  const creators = [
    ...new Set(models.map((m) => m.creator).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  container.innerHTML = creators
    .map(
      (creator) =>
        `<span class="legend-item"><span class="swatch" style="background:${colorFor(
          creator,
        )}"></span>${escapeHtml(creator)}</span>`,
    )
    .join("");
}

function renderUnmatched(unmatched) {
  const panel = el("unmatched-panel");
  const list = el("unmatched-list");
  const items = unmatched.flatMap((model) =>
    tierVariants(model, { plan, tierFilter }),
  );
  panel.hidden = items.length === 0;
  list.innerHTML = items
    .map((u) => {
      const p = u.pricing;
      const price = fmtBlended(p);
      const tokens = fmtTokens(p);
      const extra =
        price !== "–" || tokens !== "–"
          ? ` <span class="muted">· ${price}/1M · ${tokens}/mo</span>`
          : "";
      const tier = u.tier
        ? ` <span class="muted">(${escapeHtml(u.tier)})</span>`
        : "";
      return `<li title="${escapeHtml(u.id)}">${escapeHtml(u.name)}${tier}${extra}</li>`;
    })
    .join("");
}

/** Apply the bounded column layout as normalised percentages of the table width. */
function applyColumnLayout() {
  const table = el("table");
  if (!table) return;
  table.style.minWidth = `${TABLE_MIN_WIDTH}px`;
  const width = table.getBoundingClientRect().width;
  if (!width) return;
  const widths = resolveColumnWidths(TABLE_COLUMNS, width);
  TABLE_COLUMNS.forEach((column, index) => {
    const col = table.querySelector(`col.${column.cls}`);
    if (col) col.style.width = `${(widths[index] / width) * 100}%`;
  });
}

function wireColumnLayout() {
  applyColumnLayout();
  const table = el("table");
  if (!table) return;
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(applyColumnLayout).observe(table);
  } else {
    window.addEventListener("resize", applyColumnLayout);
  }
}

/**
 * Wire a segmented control: one handler per button, active state kept in sync,
 * and a re-render after the value changes.
 */
function wireSegmented(containerId, attribute, apply) {
  const container = el(containerId);
  if (!container) return;
  const buttons = [...container.querySelectorAll(".segmented-btn")];
  for (const btn of buttons) {
    const selected = btn.classList.contains("active");
    btn.setAttribute("aria-pressed", String(selected));
    btn.addEventListener("click", () => {
      apply(btn.dataset[attribute]);
      for (const other of buttons) {
        const active = other === btn;
        other.classList.toggle("active", active);
        other.setAttribute("aria-pressed", String(active));
      }
      render();
    });
  }
}

function wireControls() {
  el("refresh").addEventListener("click", () => loadData(true));
  el("banner-close").addEventListener("click", () => {
    dismissedBanner = el("banner-text").textContent;
    el("banner").hidden = true;
  });

  for (const info of document.querySelectorAll(".info")) {
    // Prevent clicks on an info icon inside a sortable <th> from sorting.
    info.addEventListener("click", (e) => e.stopPropagation());
  }

  wireSegmented("plan-filter", "plan", (value) => {
    plan = value;
  });
  wireSegmented("privacy-filter", "filter", (value) => {
    privacyFilter = value;
  });
  wireSegmented("tier-filter", "tier", (value) => {
    tierFilter = value;
  });
  wireSegmented("chart-scale", "scale", (value) => {
    logX = value === "log";
  });
  wireSegmented("pareto-pricing", "pareto", (value) => {
    paretoMode = value;
  });

  for (const th of document.querySelectorAll("th.sortable")) {
    th.addEventListener("click", () => {
      const key = th.dataset.key;
      if (sortKey === key) sortDir = sortDir === "asc" ? "desc" : "asc";
      else {
        sortKey = key;
        sortDir = key === "name" || key === "creator" ? "asc" : "desc";
      }
      for (const other of document.querySelectorAll("th.sortable")) {
        delete other.dataset.dir;
      }
      th.dataset.dir = sortDir;
      renderTable();
    });
  }
}

wireColumnLayout();
wireControls();
loadData(false);
