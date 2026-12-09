import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDashboard } from "../lib/match.mjs";

function aaModel(slug, name = slug, extra = {}) {
  return {
    slug,
    name,
    model_creator: { name: "Test Creator" },
    release_date: "2026-01-01",
    evaluations: {
      artificial_analysis_intelligence_index: 50,
      artificial_analysis_engineering_index: 40,
    },
    ...extra,
  };
}

function goModel(id, base, extra = {}) {
  const pricing = {
    blended: 1,
    unlimited: false,
    monthlyUsd: 10,
    monthlyTokens: 10,
  };
  return {
    id,
    type: "chat",
    base,
    displayName: base,
    pricing,
    plans: { go: pricing, plus: pricing, teams: pricing },
    tiers: [],
    promo: null,
    privacy: {
      training: "Not used",
      retention: "0 days",
      zdr: true,
      group: "zdr",
      note: null,
    },
    ...extra,
  };
}

function build(goModels, aaModels, meta = {}) {
  return buildDashboard(goModels, aaModels, {
    overrides: new Map(),
    ...meta,
  });
}

test("buildDashboard filters non-chat models and counts them by type", () => {
  const dashboard = build(
    [
      goModel("chat-1", "Chat One"),
      goModel("dec-1", "Decision One", { type: "decision" }),
      goModel("emb-1", "Embed One", { type: "embedding" }),
    ],
    [aaModel("chat-one", "Chat One")],
  );

  assert.equal(dashboard.counts.go, 1);
  assert.equal(dashboard.counts.matched, 1);
  assert.equal(dashboard.counts.unmatched, 0);
  assert.equal(dashboard.counts.priced, 1);
  assert.equal(dashboard.counts.skippedNonChat, 2);
  assert.deepEqual(dashboard.counts.skippedByType, {
    decision: 1,
    embedding: 1,
  });

  const model = dashboard.models[0];
  assert.equal(model.creator, "Test Creator");
  assert.equal(model.metrics.intelligence, 50);
  assert.equal(model.metrics.engineering, 40);
});

test("buildDashboard matches normalised names and records the AA variant", () => {
  const dashboard = build(
    [goModel("luna", "GPT 5.6 Luna")],
    [aaModel("gpt-5-6-luna-high", "GPT-5.6 Luna (High)")],
  );

  assert.equal(dashboard.counts.matched, 1);
  const model = dashboard.models[0];
  assert.equal(model.aaSlug, "gpt-5-6-luna-high");
  assert.equal(model.variant, "High");
  assert.equal(model.viaOverride, false);
  assert.match(model.url, /gpt-5-6-luna-high/);
});

test("buildDashboard prefers the plain slug over effort variants", () => {
  const dashboard = build(
    [goModel("luna", "GPT 5.6 Luna")],
    [
      aaModel("gpt-5-6-luna-high", "GPT-5.6 Luna (High)"),
      aaModel("gpt-5-6-luna", "GPT-5.6 Luna"),
    ],
  );

  assert.equal(dashboard.models[0].aaSlug, "gpt-5-6-luna");
});

test("buildDashboard prefers the higher effort when no plain slug exists", () => {
  const dashboard = build(
    [goModel("m", "M")],
    [aaModel("m-high", "M (High)"), aaModel("m-max", "M (Max)")],
  );

  assert.equal(dashboard.models[0].aaSlug, "m-max");
  assert.equal(dashboard.models[0].variant, "Max");
});

test("buildDashboard matches across AA date stamps and Go suffixes", () => {
  const dashboard = build(
    [
      goModel("gemini", "Gemini 4 Argon"),
      goModel("muse", "Muse Spark 1.3 Contributor"),
    ],
    [
      aaModel("gemini-4-argon-20250902", "Gemini 4 Argon"),
      aaModel("muse-spark-1-3", "Muse Spark 1.3"),
    ],
  );

  assert.equal(dashboard.counts.matched, 2);
  assert.deepEqual(
    dashboard.models.map((model) => model.aaSlug).sort(),
    ["gemini-4-argon-20250902", "muse-spark-1-3"],
  );
});

test("buildDashboard applies an explicit override and carries its note", () => {
  const overrides = new Map([
    ["alias-id", { slug: "real-slug", note: "manual mapping" }],
  ]);
  const dashboard = build(
    [goModel("alias-id", "Alias")],
    [aaModel("real-slug", "Real")],
    { overrides },
  );

  const model = dashboard.models[0];
  assert.equal(model.aaSlug, "real-slug");
  assert.equal(model.viaOverride, true);
  assert.equal(model.note, "manual mapping");
});

test("buildDashboard warns when an override slug is missing and falls back", () => {
  const overrides = new Map([
    ["alias-id", { slug: "missing-slug", note: null }],
  ]);
  const dashboard = build(
    [goModel("alias-id", "Alias")],
    [aaModel("alias", "Alias")],
    { overrides, warnings: ["server warning"] },
  );

  assert.equal(dashboard.warnings[0], "server warning");
  assert.match(dashboard.warnings[1], /^overrides\.json: "alias-id"/);
  assert.match(dashboard.warnings[1], /"missing-slug"/);
  assert.match(dashboard.warnings[1], /automatic matching/);

  const model = dashboard.models[0];
  assert.equal(model.viaOverride, false);
  assert.equal(model.aaSlug, "alias");
});

test("buildDashboard keeps unmatched models in the Go field shape", () => {
  const dashboard = build([goModel("unknown", "No Match")], []);

  assert.equal(dashboard.counts.unmatched, 1);
  assert.deepEqual(
    Object.keys(dashboard.unmatched[0]).sort(),
    ["baseId", "id", "name", "plans", "pricing", "privacy", "promo", "tiers"],
  );
  assert.equal(dashboard.unmatched[0].name, "No Match");
});

test("buildDashboard counts only matched models with pricing", () => {
  const dashboard = build(
    [
      goModel("a", "A"),
      goModel("b", "B", { pricing: null, plans: {} }),
    ],
    [aaModel("a", "A"), aaModel("b", "B")],
  );

  assert.equal(dashboard.counts.matched, 2);
  assert.equal(dashboard.counts.priced, 1);
});
