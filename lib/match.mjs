import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./env.mjs";

/**
 * Ranking for Artificial Analysis reasoning-effort variants. Higher wins when
 * two candidates share a normalised name and the same number of stripped tokens.
 */
const VARIANT_RANK = {
  xhigh: 6,
  max: 5,
  high: 4,
  medium: 3,
  reasoning: 2,
  thinking: 2,
  low: 1,
  min: 0,
  nonreasoning: 0,
};

/** Go-side packaging labels that are not part of a model's identity. */
const GO_SUFFIX_TOKENS = new Set(["free", "preview", "contributor"]);

/** Artificial Analysis date/checkpoint stamps such as 0813 or 20250902. */
const CHECKPOINT_TOKEN = /^\d{4,}$/;

/** Current Artificial Analysis Intelligence Index version, shown in the UI. */
export const AA_INDEX_VERSION = "5.0";

/** Lowercase tokens on letters/digits; joins keep versions comparable. */
function tokenize(value, { stripPackaging = false } = {}) {
  const s = String(value ?? "")
    .toLowerCase()
    .replace(/non-?reasoning/g, "nonreasoning");
  const parts = s.split(/[^a-z0-9]+/).filter(Boolean);
  if (!stripPackaging) return parts;
  while (parts.length > 1 && GO_SUFFIX_TOKENS.has(parts[parts.length - 1])) {
    parts.pop();
  }
  return parts;
}

function joinTokens(parts) {
  return parts.join("");
}

function stripTrailingParen(value) {
  return String(value ?? "")
    .replace(/\s*\([^()]*\)\s*$/, "")
    .trim();
}

function withoutCheckpoints(parts) {
  return parts.filter((part) => !CHECKPOINT_TOKEN.test(part));
}

function hasCheckpoint(parts) {
  return parts.some((part) => CHECKPOINT_TOKEN.test(part));
}

function startsWithTokens(parts, prefix) {
  if (!prefix.length || parts.length <= prefix.length) return false;
  return prefix.every((part, i) => parts[i] === part);
}

/** Variant metadata used to rank AA entries that share a name key. */
function variantMeta(slugTokens) {
  let removed = 0;
  let rank = 0;
  for (const token of slugTokens) {
    if (CHECKPOINT_TOKEN.test(token) || token in VARIANT_RANK) {
      removed += 1;
      rank = Math.max(rank, VARIANT_RANK[token] ?? 0);
    }
  }
  return { removed, rank };
}

function addKey(map, key, candidate) {
  if (!key) return;
  const list = map.get(key);
  if (list) {
    if (!list.includes(candidate)) list.push(candidate);
  } else {
    map.set(key, [candidate]);
  }
}

/**
 * Index AA models by display name, slug and creator-rebased names.
 * Strict keys keep every identity word; loose keys drop 4+ digit date stamps
 * for the guarded fallback. Creator-rebased keys are only used when the Go
 * canonical provider matches the AA creator.
 */
function buildAaIndex(aaModels) {
  const bySlug = new Map();
  const nameIndex = new Map();
  const slugIndex = new Map();
  const creatorIndex = new Map();
  const looseNameIndex = new Map();
  const looseSlugIndex = new Map();
  const looseCreatorIndex = new Map();

  for (const aa of aaModels) {
    if (!aa?.slug) continue;
    bySlug.set(aa.slug, aa);

    const slugTokens = tokenize(aa.slug);
    const meta = variantMeta(slugTokens);
    const creatorTokens = tokenize(aa.model_creator?.name);
    const displaySource = aa.name ? stripTrailingParen(aa.name) : aa.slug;
    const nameTokenLists = [
      tokenize(displaySource),
      tokenize(displaySource, { stripPackaging: true }),
    ];
    const checkpointTokens = new Set();
    for (const tokens of [...nameTokenLists, slugTokens]) {
      for (const token of tokens) {
        if (CHECKPOINT_TOKEN.test(token)) checkpointTokens.add(token);
      }
    }
    const candidate = {
      aa,
      removed: meta.removed,
      rank: meta.rank,
      creatorNorm: joinTokens(creatorTokens),
      checkpointTokens,
    };

    for (const tokens of nameTokenLists) {
      addKey(nameIndex, joinTokens(tokens), candidate);
      addKey(looseNameIndex, joinTokens(withoutCheckpoints(tokens)), candidate);
    }

    addKey(slugIndex, joinTokens(slugTokens), candidate);
    addKey(
      looseSlugIndex,
      joinTokens(withoutCheckpoints(slugTokens)),
      candidate,
    );

    for (const tokens of [...nameTokenLists, slugTokens]) {
      if (!startsWithTokens(tokens, creatorTokens)) continue;
      const rebased = tokens.slice(creatorTokens.length);
      addKey(creatorIndex, joinTokens(rebased), candidate);
      addKey(looseCreatorIndex, joinTokens(withoutCheckpoints(rebased)), candidate);
    }
  }

  return {
    bySlug,
    nameIndex,
    slugIndex,
    creatorIndex,
    looseNameIndex,
    looseSlugIndex,
    looseCreatorIndex,
  };
}

/** Normalised lookup keys from a Go model's display name, id and canonical id. */
function goIdentity(goModel) {
  const displayTokens = tokenize(goModel.base, { stripPackaging: true });
  const idTokens = tokenize(goModel.id, { stripPackaging: true });
  const canonical = typeof goModel.canonicalId === "string" ? goModel.canonicalId : "";
  let providerNorm = "";
  let tailTokens = [];
  if (canonical) {
    const slash = canonical.indexOf("/");
    if (slash > 0) {
      const provider = canonical.slice(0, slash);
      const modelPart = canonical.slice(slash + 1);
      providerNorm = joinTokens(tokenize(provider));
      tailTokens = tokenize(modelPart, { stripPackaging: true });
    } else {
      tailTokens = tokenize(canonical, { stripPackaging: true });
    }
  }
  const fullTokens = providerNorm ? [...tokenize(canonical.split("/")[0]), ...tailTokens] : tailTokens;

  return {
    displayKey: joinTokens(displayTokens),
    idKey: joinTokens(idTokens),
    canonTailKey: joinTokens(tailTokens),
    canonFullKey: joinTokens(fullTokens),
    providerNorm,
    checkpoints: new Set(
      [...displayTokens, ...tailTokens].filter((token) =>
        CHECKPOINT_TOKEN.test(token),
      ),
    ),
    hasCheckpoint: [goModel.base, goModel.id, canonical].some((value) =>
      hasCheckpoint(tokenize(value)),
    ),
  };
}

function collect(map, key) {
  return key ? map.get(key) ?? [] : [];
}

function dateDistance(aa, goModel) {
  const goMs = Date.parse(goModel.releaseDate ?? "");
  const aaMs = Date.parse(aa.release_date ?? "");
  if (!Number.isFinite(goMs) || !Number.isFinite(aaMs)) return Infinity;
  return Math.abs(goMs - aaMs);
}

/** Prefer the plain slug, then higher reasoning effort, shorter slug, date proximity. */
function compareCandidates(a, b, goModel) {
  if (a.removed !== b.removed) return a.removed - b.removed;
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.aa.slug.length !== b.aa.slug.length) {
    return a.aa.slug.length - b.aa.slug.length;
  }
  const dateDiff = dateDistance(a.aa, goModel) - dateDistance(b.aa, goModel);
  if (dateDiff !== 0 && !Number.isNaN(dateDiff)) return dateDiff;
  return a.aa.slug < b.aa.slug ? -1 : a.aa.slug > b.aa.slug ? 1 : 0;
}

function pickBest(candidates, goModel) {
  const unique = [...new Set(candidates)];
  if (!unique.length) return null;
  unique.sort((a, b) => compareCandidates(a, b, goModel));
  return unique[0].aa;
}

/**
 * Resolve one Go model against the AA index in confidence order:
 * canonical id, display name, Go id, creator-rebased names, then a guarded
 * date-stamp-insensitive fallback.
 */
function resolveAa(goModel, index) {
  const id = goIdentity(goModel);
  const checkpoints = [...id.checkpoints];
  const compatible = (candidate) =>
    checkpoints.every((stamp) => candidate.checkpointTokens.has(stamp));
  const choose = (pool) => pickBest(pool.filter(compatible), goModel);

  const canonical = [];
  for (const key of [id.canonTailKey, id.canonFullKey]) {
    canonical.push(...collect(index.nameIndex, key));
    canonical.push(...collect(index.slugIndex, key));
  }
  let picked = choose(canonical);
  if (picked) return picked;

  const byName = [
    ...collect(index.nameIndex, id.displayKey),
    ...collect(index.slugIndex, id.displayKey),
  ];
  picked = choose(byName);
  if (picked) return picked;

  const byId = [
    ...collect(index.slugIndex, id.idKey),
    ...collect(index.nameIndex, id.idKey),
  ];
  picked = choose(byId);
  if (picked) return picked;

  if (id.providerNorm) {
    const rebased = [];
    for (const key of [id.canonTailKey, id.displayKey, id.idKey]) {
      for (const candidate of collect(index.creatorIndex, key)) {
        if (candidate.creatorNorm && candidate.creatorNorm === id.providerNorm) {
          rebased.push(candidate);
        }
      }
    }
    picked = choose(rebased);
    if (picked) return picked;
  }

  if (!id.hasCheckpoint) {
    const looseCanonical = [];
    for (const key of [id.canonTailKey, id.canonFullKey]) {
      looseCanonical.push(...collect(index.looseNameIndex, key));
      looseCanonical.push(...collect(index.looseSlugIndex, key));
    }
    picked = choose(looseCanonical);
    if (picked) return picked;

    const looseByName = [
      ...collect(index.looseNameIndex, id.displayKey),
      ...collect(index.looseSlugIndex, id.displayKey),
    ];
    picked = choose(looseByName);
    if (picked) return picked;

    const looseById = [
      ...collect(index.looseSlugIndex, id.idKey),
      ...collect(index.looseNameIndex, id.idKey),
    ];
    picked = choose(looseById);
    if (picked) return picked;

    if (id.providerNorm) {
      const looseRebased = [];
      for (const key of [id.canonTailKey, id.displayKey, id.idKey]) {
        for (const candidate of collect(index.looseCreatorIndex, key)) {
          if (candidate.creatorNorm && candidate.creatorNorm === id.providerNorm) {
            looseRebased.push(candidate);
          }
        }
      }
      picked = choose(looseRebased);
      if (picked) return picked;
    }
  }

  return null;
}

function variantLabel(name) {
  const m = String(name ?? "").match(/\(([^)]+)\)\s*$/);
  return m ? m[1] : null;
}

function loadOverrides() {
  const file = path.join(ROOT, "overrides.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const out = new Map();
    for (const [key, value] of Object.entries(raw)) {
      if (key.startsWith("_")) continue;
      if (typeof value === "string") out.set(key, { slug: value, note: null });
      else if (value && typeof value.slug === "string")
        out.set(key, { slug: value.slug, note: value.note ?? null });
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * Go-side fields shared by matched and unmatched records. Keeping one list here
 * means a new Go field only has to be added once.
 */
function pickGoFields(goModel) {
  return {
    id: goModel.id,
    baseId: goModel.id,
    name: goModel.displayName,
    pricing: goModel.pricing ?? null,
    plans: goModel.plans ?? {},
    tiers: goModel.tiers ?? [],
    promo: goModel.promo ?? null,
    privacy: goModel.privacy ?? null,
  };
}

function toRecord(goModel, aa, { viaOverride = false, note = null } = {}) {
  const ev = aa.evaluations ?? {};
  const num = (v) => (typeof v === "number" ? v : null);

  return {
    ...pickGoFields(goModel),
    creator: aa.model_creator?.name ?? null,
    variant: variantLabel(aa.name),
    aaSlug: aa.slug,
    aaName: aa.name,
    releaseDate: aa.release_date ?? null,
    url: `https://artificialanalysis.ai/models/${encodeURIComponent(aa.slug)}`,
    viaOverride,
    note,
    metrics: {
      intelligence: num(ev.artificial_analysis_intelligence_index),
      finance: num(ev.artificial_analysis_finance_and_accounting_index),
      strategy: num(ev.artificial_analysis_strategy_and_ops_index),
      legal: num(ev.artificial_analysis_legal_index),
      healthcare: num(ev.artificial_analysis_healthcare_and_medical_index),
      engineering: num(ev.artificial_analysis_engineering_index),
      economics: num(ev.artificial_analysis_economics_index),
    },
  };
}

/**
 * Join the OpenCode Go docs model list against the Artificial Analysis catalogue.
 *
 * @param {Array} goModels  entries from parseGoData(): { id, type, base, displayName, pricing }
 * @param {Array} aaModels  Artificial Analysis catalogue
 * @param {object} meta     fetch metadata: aaFetchedAt, aaFromCache, aaTier,
 *                          goDocsFetchedAt, goDocsFromCache, aaConfigured, warnings;
 *                          optional `overrides` Map replaces overrides.json (tests)
 */
export function buildDashboard(goModels, aaModels, meta = {}) {
  const overrides = meta.overrides ?? loadOverrides();
  const warnings = [...(meta.warnings ?? [])];

  // The dashboard only compares chat models: AA's language benchmarks do not
  // cover Go's decision or embedding endpoints.
  const skippedByType = {};
  const chatModels = goModels.filter((model) => {
    const type = model.type ?? "chat";
    if (type === "chat") return true;
    skippedByType[type] = (skippedByType[type] ?? 0) + 1;
    return false;
  });
  const skippedNonChat = goModels.length - chatModels.length;
  const aaIndex = buildAaIndex(aaModels);

  const models = [];
  const unmatched = [];

  for (const goModel of chatModels) {
    const override = overrides.get(goModel.id);
    if (override) {
      const aa = aaIndex.bySlug.get(override.slug);
      if (aa) {
        models.push(
          toRecord(goModel, aa, { viaOverride: true, note: override.note }),
        );
        continue;
      }
      warnings.push(
        `overrides.json: "${goModel.id}" points at AA slug "${override.slug}", which is not in the catalogue; using automatic matching instead.`,
      );
    }

    const aa = resolveAa(goModel, aaIndex);
    if (aa) {
      models.push(toRecord(goModel, aa));
    } else {
      unmatched.push(pickGoFields(goModel));
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    aaIndexVersion: AA_INDEX_VERSION,
    aaFetchedAt: meta.aaFetchedAt ?? null,
    aaFromCache: Boolean(meta.aaFromCache),
    aaTier: meta.aaTier ?? null,
    goDocsFetchedAt: meta.goDocsFetchedAt ?? null,
    goDocsFromCache: Boolean(meta.goDocsFromCache),
    aaConfigured: Boolean(meta.aaConfigured),
    warnings,
    counts: {
      go: chatModels.length,
      matched: models.length,
      unmatched: unmatched.length,
      priced: models.filter((m) => m.pricing).length,
      skippedNonChat,
      skippedByType,
    },
    models,
    unmatched,
  };
}
