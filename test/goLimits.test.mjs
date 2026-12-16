import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCostTiers,
  normalizeKey,
  parseGoData,
  parsePrivacy,
} from "../lib/goLimits.mjs";

function baseCost() {
  return {
    text: {
      input: { price: 1, cache: { read: 0.1, write: 1.25 } },
      output: { price: 4 },
    },
  };
}

function goEndpointModel(extra = {}) {
  return {
    id: "alpha",
    name: "Alpha 1",
    type: "chat",
    cost: baseCost(),
    go: {
      monthly_usage: { go: 10, "go-plus": 20, "go-teams": 200 },
      training: false,
      zdr: true,
    },
    ...extra,
  };
}

function privacyTable(rows) {
  return [
    "## Privacy",
    "",
    "| Model | Data retention |",
    "| --- | --- |",
    ...rows.map(([name, retention]) => `| ${name} | ${retention} |`),
    "",
    "- \\* Retained prompts are renewed monthly for review.",
  ].join("\n");
}

test("buildCostTiers returns the base row when there are no overrides", () => {
  const tiers = buildCostTiers({ cost: baseCost() });

  assert.equal(tiers.length, 1);
  assert.equal(tiers[0].tier, null);
  assert.equal(tiers[0].kind, null);
  assert.deepEqual(tiers[0].row, {
    input: 1,
    output: 4,
    cachedRead: 0.1,
    cachedWrite: 1.25,
  });
});

test("buildCostTiers splits context overrides and applies their prices", () => {
  const cost = {
    text: {
      input: {
        price: 1,
        cache: { read: 0.1 },
        overrides: [
          {
            when: { context: { gt: 200000 } },
            price: 2,
            cache: { read: 0.2, write: 3 },
          },
        ],
      },
      output: {
        price: 4,
        overrides: [{ when: { context: { gt: 200000 } }, price: 8 }],
      },
    },
  };

  const tiers = buildCostTiers({ cost });
  assert.deepEqual(
    tiers.map((tier) => tier.tier),
    ["≤ 200K tokens", "> 200K tokens"],
  );
  assert.ok(tiers.every((tier) => tier.kind === "context"));
  assert.deepEqual(tiers[0].row, {
    input: 1,
    output: 4,
    cachedRead: 0.1,
    cachedWrite: null,
  });
  assert.deepEqual(tiers[1].row, {
    input: 2,
    output: 8,
    cachedRead: 0.2,
    cachedWrite: 3,
  });
});

test("buildCostTiers handles multiple context thresholds", () => {
  const cost = {
    text: {
      input: {
        price: 1,
        cache: { read: 0.1 },
        overrides: [
          { when: { context: { gt: 100000 } }, price: 2 },
          { when: { context: { gt: 1000000 } }, price: 3 },
        ],
      },
      output: {
        price: 4,
        overrides: [{ when: { context: { gt: 1000000 } }, price: 9 }],
      },
    },
  };

  const tiers = buildCostTiers({ cost });
  assert.deepEqual(
    tiers.map((tier) => tier.tier),
    ["≤ 100K tokens", "> 100K tokens", "> 1M tokens"],
  );
  assert.equal(tiers[1].row.input, 2);
  assert.equal(tiers[1].row.output, 4);
  assert.equal(tiers[2].row.input, 3);
  assert.equal(tiers[2].row.output, 9);
});

test("buildCostTiers turns a time multiplier into Off-Peak and Peak rows", () => {
  const cost = baseCost();
  cost.multipliers = [{ factor: 2, when: { utc_days: { in: ["mon"] } } }];

  const tiers = buildCostTiers({ cost });
  assert.deepEqual(
    tiers.map((tier) => tier.tier),
    ["Off-Peak", "Peak"],
  );
  assert.ok(tiers.every((tier) => tier.kind === "time"));
  assert.deepEqual(tiers[0].row, {
    input: 1,
    output: 4,
    cachedRead: 0.1,
    cachedWrite: 1.25,
  });
  assert.deepEqual(tiers[1].row, {
    input: 2,
    output: 8,
    cachedRead: 0.2,
    cachedWrite: 2.5,
  });
});

test("buildCostTiers ignores date-scoped multipliers (promos, not tiers)", () => {
  const cost = baseCost();
  cost.multipliers = [
    { factor: 2, when: { date: { gte: "2999-01-01T00:00:00Z" } } },
  ];

  const tiers = buildCostTiers({ cost });
  assert.equal(tiers.length, 1);
  assert.equal(tiers[0].kind, null);
});

test("buildCostTiers accepts an object-valued cache write price", () => {
  const cost = {
    text: {
      input: {
        price: 1,
        cache: { read: 0.1, write: { "5m": 2, "1h": 3 } },
      },
      output: { price: 4 },
    },
  };

  const [tier] = buildCostTiers({ cost });
  assert.equal(tier.row.cachedWrite, 2);
});

test("parsePrivacy reads the retention table and attaches starred footnotes", () => {
  const mdx = privacyTable([
    ["Alpha", "0 days"],
    ["Beta", "30 days\\*"],
  ]);

  const privacy = parsePrivacy(mdx);
  assert.equal(privacy.size, 2);
  assert.deepEqual(privacy.get("alpha"), { retention: "0 days", note: null });
  assert.equal(privacy.get("beta").retention, "30 days*");
  assert.match(privacy.get("beta").note, /renewed monthly/);
});

test("parsePrivacy returns an empty map without a Privacy heading", () => {
  assert.equal(parsePrivacy("# Some other section").size, 0);
});

test("parseGoData builds pricing, plans, tiers and privacy", () => {
  const { models } = parseGoData(
    { data: [goEndpointModel()] },
    privacyTable([["Alpha 1", "30 days"]]),
  );

  assert.equal(models.length, 1);
  const model = models[0];
  assert.equal(model.id, "alpha");
  assert.equal(model.type, "chat");
  assert.equal(model.base, "Alpha 1");
  assert.equal(model.displayName, "Alpha 1");
  assert.ok(!("name" in model));
  assert.ok(!("tier" in model));
  assert.equal(model.canonicalId, null);
  assert.equal(model.releaseDate, null);

  assert.equal(model.pricing, model.plans.go);
  assert.equal(model.pricing.blended, 0.16585);
  assert.equal(model.pricing.monthlyUsd, 10);
  assert.ok(
    Math.abs(model.pricing.monthlyTokens - 10 / 0.16585) < 1e-9,
  );
  assert.equal(model.plans.plus.monthlyUsd, 20);
  assert.equal(model.plans.teams.monthlyUsd, 200);

  assert.equal(model.tiers.length, 1);
  assert.equal(model.tiers[0].tier, null);
  assert.equal(model.tiers[0].pricing, model.plans.go);

  assert.equal(model.privacy.training, "Not used");
  assert.equal(model.privacy.retention, "30 days");
  assert.equal(model.privacy.zdr, true);
  assert.equal(model.privacy.group, "zdr");
  assert.equal(model.promo, null);
});

test("parseGoData marks a zero-price model without allowance as unlimited", () => {
  const free = goEndpointModel({
    id: "free",
    name: "Free Model",
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    go: { monthly_usage: { go: null }, training: true, zdr: false },
  });

  const { models } = parseGoData({ data: [free] });
  const model = models[0];
  assert.equal(model.pricing.blended, 0);
  assert.equal(model.pricing.unlimited, true);
  assert.equal(model.pricing.monthlyUsd, null);
  assert.equal(model.pricing.monthlyTokens, null);
  assert.equal(model.privacy.training, "Yes");
  assert.equal(model.privacy.retention, "Not ZDR");
  assert.equal(model.privacy.group, "contributor");
});

test("parseGoData keeps canonical id and release date for matching", () => {
  const { models } = parseGoData({
    data: [
      goEndpointModel({
        canonical_id: "provider/model-1214",
        release_date: "2026-12-14",
      }),
    ],
  });
  assert.equal(models[0].canonicalId, "provider/model-1214");
  assert.equal(models[0].releaseDate, "2026-12-14");
});

test("parseGoData keeps non-chat types for the matcher to filter", () => {
  const { models } = parseGoData({
    data: [goEndpointModel({ id: "emb", name: "Embed 1", type: "embedding" })],
  });
  assert.equal(models[0].type, "embedding");
});

test("parseGoData tolerates a trailing checkpoint suffix in the privacy lookup", () => {
  const { models } = parseGoData(
    { data: [goEndpointModel({ name: "Alpha 1 1017" })] },
    privacyTable([["Alpha 1", "45 days"]]),
  );
  assert.equal(models[0].privacy.retention, "45 days");
});

test("parseGoData surfaces the next scheduled promo without a discount field", () => {
  const model = goEndpointModel();
  model.cost.multipliers = [
    { factor: 2, when: { date: { gte: "2999-01-01T00:00:00Z" } } },
  ];

  const { models } = parseGoData({ data: [model] });
  assert.deepEqual(models[0].promo, {
    startsAt: "2999-01-01T00:00:00Z",
    factor: 2,
  });
  assert.ok(!("discount" in models[0].promo));
});

test("parseGoData hides expired promos", () => {
  const model = goEndpointModel();
  model.cost.multipliers = [
    { factor: 2, when: { date: { gte: "2000-01-01T00:00:00Z" } } },
  ];

  const { models } = parseGoData({ data: [model] });
  assert.equal(models[0].promo, null);
});

test("parseGoData rejects an endpoint without a data array", () => {
  assert.throws(() => parseGoData({}), /no data array/);
});

test("normalizeKey keeps only letters and digits", () => {
  assert.equal(normalizeKey("Qwen3.8 Flash!"), "qwen38flash");
  assert.equal(normalizeKey(null), "");
});
