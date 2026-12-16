/**
 * View-model helpers: turn the /api/dashboard payload into the values the table,
 * cards and chart display. No DOM and no Chart.js, so this module can be
 * exercised on its own.
 */

/* -------------------------------------------------------------------------- */
/* Pricing projection                                                          */
/* -------------------------------------------------------------------------- */

/** Pricing for one tier under the selected subscription plan. */
function planPricing(tier, planName) {
  return tier.plans?.[planName] ?? tier.plans?.go ?? tier.pricing ?? null;
}

/** Blended price used to order tiers; unpriced tiers sort last. */
function tierBlend(pricing) {
  if (!pricing) return Infinity;
  if (pricing.unlimited) return 0;
  return pricing.blended ?? Infinity;
}

/** Every tier for a model, with a synthetic single tier for legacy/unpriced entries. */
function modelTiers(model) {
  if (model.tiers?.length) return model.tiers;
  return [
    {
      tier: null,
      kind: null,
      pricing: model.pricing,
      plans: model.plans ?? { go: model.pricing },
    },
  ];
}

/**
 * Expand a base model into the variant rows required by the current tier filter.
 * "both" keeps every tier; otherwise only the lowest/highest blended price.
 *
 * Each returned row carries `pricing` already resolved for `plan`, so callers
 * read `model.pricing` directly instead of re-resolving the plan.
 */
export function tierVariants(model, { plan = "go", tierFilter = "cheap" } = {}) {
  const allTiers = modelTiers(model).map((tier, index) => ({
    ...tier,
    index,
    active: planPricing(tier, plan),
  }));

  const blends = allTiers.map((t) => tierBlend(t.active));
  const min = Math.min(...blends);
  const max = Math.max(...blends);

  let selected = allTiers;
  if (tierFilter !== "both" && allTiers.length > 1) {
    const pick = (a, b) =>
      tierFilter === "expensive"
        ? tierBlend(b.active) > tierBlend(a.active)
          ? b
          : a
        : tierBlend(b.active) < tierBlend(a.active)
          ? b
          : a;
    selected = [allTiers.reduce(pick)];
  }

  return selected.map((tier) => ({
    ...model,
    baseId: model.id,
    tier: tier.tier,
    tierIndex: tier.index,
    pricing: tier.active,
    isCheapestTier: tierBlend(tier.active) === min,
    isMostExpensiveTier: tierBlend(tier.active) === max,
    multipleTiers: allTiers.length > 1,
  }));
}

/** Display label for a variant, including its tier qualifier when present. */
export function variantLabel(model) {
  return model.tier ? `${model.name} (${model.tier})` : model.name;
}

/* -------------------------------------------------------------------------- */
/* Table ordering                                                              */
/* -------------------------------------------------------------------------- */

/** Value used to sort a table row by `key`; missing values become null. */
function sortValue(m, key) {
  if (key === "name") {
    return `${m.name.toLowerCase()}\u0000${String(m.tierIndex ?? 0).padStart(2, "0")}`;
  }
  if (key === "creator") return (m.creator ?? "").toLowerCase();
  if (key === "blended") return m.pricing?.blended ?? null;
  if (key === "monthlyTokens") {
    const p = m.pricing;
    if (p?.unlimited) return Infinity;
    return p?.monthlyTokens ?? null;
  }
  if (key === "retention") {
    if (!m.privacy) return null;
    return m.privacy.group === "zdr" ? 3 : m.privacy.group === "retained" ? 2 : 1;
  }
  return m.metrics?.[key] ?? null;
}

/** Compare two criterion values; empty values always sort last. */
function compareValues(av, bv, dir) {
  const aEmpty = av == null || av === "";
  const bEmpty = bv == null || bv === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  return av < bv ? -dir : av > bv ? dir : 0;
}

/**
 * Resolve fixed-layout column widths from percentage shares plus optional pixel
 * minimums and caps. Widths are kept within bounds, and any remaining space is
 * redistributed proportionally across columns not yet at a bound.
 */
export function resolveColumnWidths(columns, totalWidth) {
  const shareTotal = columns.reduce((sum, column) => sum + column.share, 0);
  if (!(totalWidth > 0) || !(shareTotal > 0)) return columns.map(() => 0);

  const minTotal = columns.reduce((sum, column) => sum + (column.min ?? 0), 0);
  const available = Math.max(totalWidth, minTotal);
  const base = columns.map(
    (column) => (available * column.share) / shareTotal,
  );
  const inBounds = base.every((width, index) => {
    const { min, cap } = columns[index];
    return (min == null || width >= min) && (cap == null || width <= cap);
  });
  if (inBounds) return base;

  const widthsAt = (lambda) =>
    columns.map((column) => {
      let width = lambda * column.share;
      if (column.min != null && width < column.min) width = column.min;
      if (column.cap != null && width > column.cap) width = column.cap;
      return width;
    });
  const totalAt = (lambda) =>
    widthsAt(lambda).reduce((sum, width) => sum + width, 0);

  let low = 0;
  let high = 1;
  while (totalAt(high) < available && high < 1e12) high *= 2;
  if (totalAt(high) < available) return widthsAt(high);

  for (let i = 0; i < 80; i += 1) {
    const mid = (low + high) / 2;
    if (totalAt(mid) < available) low = mid;
    else high = mid;
  }
  return widthsAt((low + high) / 2);
}

/**
 * Order table rows by a priority chain: the selected column in its chosen
 * direction, then Intelligence descending, then tokens/month descending
 * (skipping whichever of the two is already the selected column).
 */
export function sortRows(rows, { key = "intelligence", dir = "desc" } = {}) {
  const criteria = [{ key, dir: dir === "asc" ? 1 : -1 }];
  if (key !== "intelligence") criteria.push({ key: "intelligence", dir: -1 });
  if (key !== "monthlyTokens") criteria.push({ key: "monthlyTokens", dir: -1 });

  return [...rows].sort((a, b) => {
    for (const criterion of criteria) {
      const result = compareValues(
        sortValue(a, criterion.key),
        sortValue(b, criterion.key),
        criterion.dir,
      );
      if (result) return result;
    }
    return 0;
  });
}

/**
 * Best all-rounder in the current view: a harmonic mean of range-normalised
 * intelligence and range-normalised log10 tokens/month. The harmonic mean keeps
 * a weak dimension from being masked by a strong one; both components get a
 * 0.1 floor so the lowest model on an axis is not zeroed out.
 *
 * @returns {{ model: object, score: number } | null}
 */
export function pickAllRounder(models) {
  const eligible = models.filter((m) => {
    const pricing = m.pricing;
    return (
      m.metrics.intelligence != null &&
      pricing &&
      !pricing.unlimited &&
      pricing.monthlyTokens > 0
    );
  });
  if (!eligible.length) return null;

  const intelligence = eligible.map((m) => m.metrics.intelligence);
  const logTokens = eligible.map((m) => Math.log10(m.pricing.monthlyTokens));
  const minIntelligence = Math.min(...intelligence);
  const maxIntelligence = Math.max(...intelligence);
  const minTokens = Math.min(...logTokens);
  const maxTokens = Math.max(...logTokens);

  const component = (value, min, max) => {
    const span = max - min;
    const normalised = span > 0 ? (value - min) / span : 1;
    return 0.1 + 0.9 * normalised;
  };

  let best = null;
  for (const model of eligible) {
    const i = component(model.metrics.intelligence, minIntelligence, maxIntelligence);
    const t = component(Math.log10(model.pricing.monthlyTokens), minTokens, maxTokens);
    const score = (2 * i * t) / (i + t);
    if (!best || score > best.score) best = { model, score };
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* Formatting                                                                  */
/* -------------------------------------------------------------------------- */

export const fmt = {
  num: (v, d = 1) => (v == null ? "–" : v.toFixed(d)),
};

export function fmtBlended(pricing) {
  if (!pricing || pricing.blended == null) return "–";
  const v = pricing.blended;
  if (v === 0) return "$0";
  return `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`;
}

/** Unlimited models have no finite tokens/month figure. */
export function isUnlimitedPricing(pricing) {
  return (
    Boolean(pricing?.unlimited) ||
    (pricing?.blended === 0 && pricing?.monthlyTokens == null)
  );
}

/** Round up to the next 1/2/5 × 10^n so the unlimited cap lands on a clean value. */
export function niceCeil(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const fraction = value / base;
  const step = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return step * base;
}

export function fmtTokensValue(v) {
  if (v == null) return "–";
  if (v >= 1000) {
    const b = v / 1000;
    const digits = b < 10 ? 2 : b < 100 ? 1 : 0;
    return `${b.toLocaleString(undefined, { maximumFractionDigits: digits })}B`;
  }
  const digits = v < 10 ? 1 : 0;
  return `${v.toLocaleString(undefined, { maximumFractionDigits: digits })}M`;
}

export function fmtTokens(pricing) {
  if (!pricing) return "–";
  if (pricing.unlimited) return "∞";
  return fmtTokensValue(pricing.monthlyTokens);
}

/** Lowest and highest finite tokens/month among the supplied table rows. */
export function tokenRange(rows) {
  let min = null;
  let max = null;
  for (const row of rows) {
    const pricing = row.pricing;
    if (!pricing || isUnlimitedPricing(pricing)) continue;
    const value = pricing.monthlyTokens;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
  }
  return { min, max };
}

/** Bar width for a finite tokens/month value; unlimited or missing is null. */
export function tokenBarPercent(pricing, range) {
  if (!pricing || isUnlimitedPricing(pricing)) return null;
  const value = pricing.monthlyTokens;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const { min, max } = range ?? {};
  if (min == null || max == null || max <= min) return 0;
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
}

/** Lowest and highest finite intelligence scores among the supplied rows. */
export function intelligenceRange(rows) {
  let min = null;
  let max = null;
  for (const row of rows) {
    const value = row.metrics?.intelligence;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
  }
  return { min, max };
}

/** Bar width for a finite intelligence score; missing scores are null. */
export function intelligenceBarPercent(value, range) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const { min, max } = range ?? {};
  if (min == null || max == null || max <= min) return 0;
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
}

/**
 * X position for unlimited tokens/month points: 5% beyond the largest finite
 * value, or 5% of the log span beyond it when the usage axis is logarithmic.
 */
export function unlimitedXFor(finiteTokens, logX = false) {
  const values = finiteTokens.filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  if (!values.length) return 1.05;
  const max = Math.max(...values);
  const min = Math.min(...values);
  if (logX && max > min) return max * (max / min) ** 0.05;
  return max * 1.05;
}

/** Only show a promo while its scheduled price change is still ahead. */
function activePromo(promo) {
  const startsAt = promo?.startsAt ? Date.parse(promo.startsAt) : NaN;
  if (!Number.isFinite(startsAt) || startsAt <= Date.now()) return null;
  return { ...promo, startsAt };
}

/** Format a promo boundary as a short UTC date. */
function fmtPromoDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Inline badge markup; `variant` maps to a `.badge.<variant>` style class. */
export function badge(text, { variant = "", title = "" } = {}) {
  const cls = variant ? `badge ${variant}` : "badge";
  const attr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<span class="${cls}"${attr}>${escapeHtml(text)}</span>`;
}

/** "bonus" badge for a limited-time price discount. */
export function promoBadge(model) {
  const promo = activePromo(model.promo);
  if (!promo) return "";
  const pct = Math.round((1 - 1 / promo.factor) * 100);
  const endsOn = fmtPromoDate(promo.startsAt - 86_400_000);
  return badge("bonus", { variant: "warn", title: `${pct}% off until ${endsOn}` });
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]),
  );
}

/* -------------------------------------------------------------------------- */
/* Creator colours                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Stable, distinct colour per model creator.
 *
 * Built for *even hue coverage* rather than raw maximum-separation: the wheel
 * is sampled roughly every 30 degrees, lightness alternates between neighbours,
 * and three neutral greys plus a yellow and an olive are included. The closest
 * pair is ~9.1 apart in OKLab (the two neighbouring warms, orange/gold), and
 * there are no unintentionally muddy near-neighbours — the previous list had
 * e.g. "#2f6feb" vs "#2563eb" at only 3.1.
 *
 * Keep pairs well separated if you edit this, especially within one hue family.
 */
const CREATOR_PALETTE = [
  "#E14754", // red
  "#F58B4B", // orange
  "#ECAA0B", // yellow / gold
  "#989900", // olive
  "#2C9302", // green
  "#14532D", // deep green
  "#31BE98", // teal
  "#0891B2", // cyan
  "#236ADE", // blue
  "#9476FE", // violet
  "#AE42C5", // magenta
  "#F46EB4", // pink
  "#94A3B8", // light grey
  "#64748B", // mid grey
  "#334155", // dark slate
  "#8B5E3C", // brown
];

/**
 * Probe offset used to resolve palette collisions. Coprime with the palette
 * length, so probing visits every slot, and far enough from +1 that a clash
 * resolves to a very different colour instead of a neighbouring hue.
 */
const PROBE_STRIDE = 7;

const NEUTRAL_COLOR = "#9aa4b2";

let creatorColors = new Map();

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

/**
 * Deterministic, collision-free colour per creator. Starts from a hash of the
 * name and probes with a coprime stride for a free slot, so colours stay stable
 * per creator while never clashing (as long as there are fewer creators than
 * palette entries).
 *
 * Call with the full model list so colours do not change when filters do.
 */
export function refreshCreatorColors(models) {
  const creators = [...new Set(models.map((m) => m.creator).filter(Boolean))].sort();
  const map = new Map();
  const used = new Set();
  for (const creator of creators) {
    let idx = hashString(creator) % CREATOR_PALETTE.length;
    let tries = 0;
    while (used.has(idx) && tries < CREATOR_PALETTE.length) {
      idx = (idx + PROBE_STRIDE) % CREATOR_PALETTE.length;
      tries += 1;
    }
    used.add(idx);
    map.set(creator, CREATOR_PALETTE[idx]);
  }
  creatorColors = map;
  return map;
}

export function colorFor(creator) {
  if (!creator) return NEUTRAL_COLOR;
  return creatorColors.get(creator) ?? NEUTRAL_COLOR;
}

/* -------------------------------------------------------------------------- */
/* Chart math                                                                  */
/* -------------------------------------------------------------------------- */

export function round(v) {
  return typeof v === "number" ? Math.round(v * 100) / 100 : v;
}

/** Median of a numeric array, or null when it is empty. */
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Non-dominated models on (tokens/mo, intelligence): keep a model only when no
 * other model offers both more tokens (i.e. is cheaper) and a higher score.
 *
 * Cheaper means further right, so the frontier is walked from the cheapest
 * point leftwards, keeping each strictly smarter model. Returned left to right,
 * intelligence descending.
 */
export function paretoFrontier(points) {
  const sorted = points
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => b.x - a.x || b.y - a.y);

  const out = [];
  let bestY = -Infinity;
  for (const p of sorted) {
    if (p.y > bestY) {
      out.push(p);
      bestY = p.y;
    }
  }
  return out.reverse();
}
