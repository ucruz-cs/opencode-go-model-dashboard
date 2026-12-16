import { test } from "node:test";
import assert from "node:assert/strict";
import {
  badge,
  colorFor,
  escapeHtml,
  fmt,
  fmtBlended,
  fmtTokens,
  fmtTokensValue,
  intelligenceBarPercent,
  intelligenceRange,
  median,
  niceCeil,
  paretoFrontier,
  pickAllRounder,
  promoBadge,
  refreshCreatorColors,
  resolveColumnWidths,
  sortRows,
  tierVariants,
  tokenBarPercent,
  tokenRange,
  unlimitedXFor,
  variantLabel,
} from "../public/model.js";

function pricing(blended, extra = {}) {
  return {
    blended,
    unlimited: false,
    monthlyUsd: 10,
    monthlyTokens: 10,
    ...extra,
  };
}

function tier(label, blended, extra = {}) {
  const go = pricing(blended);
  const plus = pricing(blended + 1);
  return {
    tier: label,
    kind: "context",
    pricing: go,
    plans: { go, plus },
    ...extra,
  };
}

test("tierVariants creates a synthetic tier and resolves the selected plan", () => {
  const model = {
    id: "m1",
    name: "Model 1",
    pricing: pricing(1),
    plans: { go: pricing(1), plus: pricing(2) },
  };
  const rows = tierVariants(model, { plan: "plus", tierFilter: "cheap" });

  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.pricing, model.plans.plus);
  assert.equal(row.baseId, "m1");
  assert.equal(row.tier, null);
  assert.equal(row.multipleTiers, false);
  assert.equal(row.isCheapestTier, true);
  assert.equal(row.isMostExpensiveTier, true);
});

test("tierVariants falls back to the Go plan when the selected plan is missing", () => {
  const onlyGo = {
    id: "m2",
    name: "Model 2",
    tiers: [
      {
        tier: null,
        kind: null,
        pricing: pricing(2),
        plans: { go: pricing(2) },
      },
    ],
  };
  const [row] = tierVariants(onlyGo, { plan: "teams", tierFilter: "cheap" });
  assert.equal(row.pricing, onlyGo.tiers[0].plans.go);
});

test("tierVariants picks the cheap/expensive tier and keeps metadata in all-tiers mode", () => {
  const model = {
    id: "m3",
    name: "Model 3",
    tiers: [tier("≤ 200K tokens", 1), tier("> 200K tokens", 3)],
  };

  const [cheap] = tierVariants(model, { plan: "go", tierFilter: "cheap" });
  assert.equal(cheap.tier, "≤ 200K tokens");

  const [expensive] = tierVariants(model, { plan: "go", tierFilter: "expensive" });
  assert.equal(expensive.tier, "> 200K tokens");

  const both = tierVariants(model, { plan: "go", tierFilter: "both" });
  assert.deepEqual(
    both.map((row) => row.tier),
    ["≤ 200K tokens", "> 200K tokens"],
  );
  assert.deepEqual(
    both.map((row) => row.tierIndex),
    [0, 1],
  );
  assert.equal(both[0].isCheapestTier, true);
  assert.equal(both[0].isMostExpensiveTier, false);
  assert.equal(both[1].isCheapestTier, false);
  assert.equal(both[1].isMostExpensiveTier, true);
  assert.ok(both.every((row) => row.multipleTiers));
});

test("tierVariants treats unlimited pricing as cheapest", () => {
  const free = tier("Free", 0, {
    pricing: { blended: 0, unlimited: true },
    plans: { go: { blended: 0, unlimited: true } },
  });
  const paid = tier("Paid", 5);
  const model = { id: "m4", name: "Model 4", tiers: [paid, free] };

  const [cheap] = tierVariants(model, { plan: "go", tierFilter: "cheap" });
  assert.equal(cheap.tier, "Free");

  const [expensive] = tierVariants(model, { plan: "go", tierFilter: "expensive" });
  assert.equal(expensive.tier, "Paid");

  const freeRow = tierVariants(model, { plan: "go", tierFilter: "both" }).find(
    (row) => row.tier === "Free",
  );
  assert.equal(freeRow.isCheapestTier, true);
});

test("variantLabel appends the tier qualifier", () => {
  assert.equal(variantLabel({ name: "Model", tier: "Peak" }), "Model (Peak)");
  assert.equal(variantLabel({ name: "Model", tier: null }), "Model");
});

function row(
  name,
  {
    intelligence = null,
    tokens = null,
    unlimited = false,
    blended = null,
    engineering = null,
    creator = "",
    group = null,
  } = {},
) {
  return {
    name,
    creator,
    tierIndex: 0,
    metrics: { intelligence, engineering },
    pricing: { unlimited, monthlyTokens: unlimited ? null : tokens, blended },
    privacy: group ? { group } : null,
  };
}

function names(rows) {
  return rows.map((r) => r.name);
}

function candidate(name, intelligence, tokens) {
  return {
    name,
    metrics: { intelligence },
    pricing: { unlimited: false, monthlyTokens: tokens },
  };
}

test("pickAllRounder prefers a balanced model over one-dimensional extremes", () => {
  const picked = pickAllRounder([
    candidate("smartest", 100, 1),
    candidate("cheapest", 1, 10000),
    candidate("balanced", 50, 100),
  ]);

  assert.equal(picked.model.name, "balanced");
  assert.ok(picked.score > 0.5);
});

test("pickAllRounder rewards more tokens at equal intelligence", () => {
  const picked = pickAllRounder([
    candidate("low", 40, 100),
    candidate("high", 40, 1000),
  ]);

  assert.equal(picked.model.name, "high");
});

test("pickAllRounder returns score 1 for a single eligible model", () => {
  const only = candidate("only", 42, 500);
  assert.deepEqual(pickAllRounder([only]), { model: only, score: 1 });
});

test("pickAllRounder ignores ineligible models and empty views", () => {
  assert.equal(pickAllRounder([]), null);
  assert.equal(
    pickAllRounder([
      {
        name: "unscored",
        metrics: { intelligence: null },
        pricing: { unlimited: false, monthlyTokens: 10 },
      },
    ]),
    null,
  );
  assert.equal(
    pickAllRounder([
      {
        name: "unlimited",
        metrics: { intelligence: 30 },
        pricing: { unlimited: true, monthlyTokens: null },
      },
    ]),
    null,
  );
});

test("pickAllRounder handles equal values without dividing by zero", () => {
  const a = candidate("a", 30, 100);
  const b = candidate("b", 30, 100);
  const picked = pickAllRounder([a, b]);

  assert.equal(picked.model, a);
  assert.equal(picked.score, 1);
});

test("sortRows breaks equal intelligence by higher tokens/month", () => {
  const rows = [
    row("low", { intelligence: 50, tokens: 100 }),
    row("smarter", { intelligence: 60, tokens: 5 }),
    row("high", { intelligence: 50, tokens: 1000 }),
  ];

  assert.deepEqual(names(sortRows(rows)), ["smarter", "high", "low"]);
  assert.deepEqual(names(rows), ["low", "smarter", "high"]);
});

test("sortRows keeps tokens/month descending when intelligence is ascending", () => {
  const rows = [
    row("low", { intelligence: 50, tokens: 100 }),
    row("smarter", { intelligence: 60, tokens: 5 }),
    row("high", { intelligence: 50, tokens: 1000 }),
  ];

  assert.deepEqual(
    names(sortRows(rows, { key: "intelligence", dir: "asc" })),
    ["high", "low", "smarter"],
  );
});

test("sortRows uses tokens/month first, then intelligence descending", () => {
  const rows = [
    row("p", { intelligence: 20, tokens: 500 }),
    row("q", { intelligence: 40, tokens: 200 }),
    row("r", { intelligence: 50, tokens: 200 }),
    row("s", { intelligence: 60, tokens: 100 }),
  ];

  assert.deepEqual(
    names(sortRows(rows, { key: "monthlyTokens", dir: "desc" })),
    ["p", "r", "q", "s"],
  );
  assert.deepEqual(
    names(sortRows(rows, { key: "monthlyTokens", dir: "asc" })),
    ["s", "r", "q", "p"],
  );
});

test("sortRows chains the selected column, then intelligence, then tokens/month", () => {
  const creatorRows = [
    row("zeta-smart", { creator: "zeta", intelligence: 90, tokens: 1 }),
    row("acme-low", { creator: "acme", intelligence: 50, tokens: 10 }),
    row("acme-smart", { creator: "acme", intelligence: 60, tokens: 1 }),
    row("acme-rich", { creator: "acme", intelligence: 50, tokens: 100 }),
  ];
  assert.deepEqual(
    names(sortRows(creatorRows, { key: "creator", dir: "asc" })),
    ["acme-smart", "acme-rich", "acme-low", "zeta-smart"],
  );

  const priceRows = [
    row("cheap-low", { blended: 1, intelligence: 40, tokens: 100 }),
    row("cheap-rich-low", { blended: 1, intelligence: 40, tokens: 500 }),
    row("cheap-smart", { blended: 1, intelligence: 50, tokens: 1 }),
    row("expensive", { blended: 5, intelligence: 90, tokens: 1000 }),
  ];
  assert.deepEqual(
    names(sortRows(priceRows, { key: "blended", dir: "asc" })),
    ["cheap-smart", "cheap-rich-low", "cheap-low", "expensive"],
  );
});

test("sortRows puts empty values last and ranks unlimited tokens ahead when descending", () => {
  const rows = [
    row("unscored", { intelligence: null, tokens: 9999 }),
    row("unlimited", { intelligence: 50, unlimited: true }),
    row("finite", { intelligence: 50, tokens: 20 }),
    row("no-allowance", { intelligence: 50, tokens: null }),
  ];

  assert.deepEqual(
    names(sortRows(rows)),
    ["unlimited", "finite", "no-allowance", "unscored"],
  );
  assert.deepEqual(
    names(
      sortRows(
        [
          row("missing-high", { intelligence: null, tokens: 100 }),
          row("missing-low", { intelligence: null, tokens: 10 }),
        ],
        { key: "monthlyTokens", dir: "asc" },
      ),
    ),
    ["missing-low", "missing-high"],
  );
});

test("sortRows preserves source order when every criterion ties", () => {
  const same = {
    creator: "acme",
    intelligence: 50,
    tokens: 100,
    blended: 1,
  };
  const a = row("a", same);
  const b = row("b", same);
  const c = row("c", same);
  const input = [a, b, c];
  const output = sortRows(input, { key: "blended", dir: "asc" });

  assert.deepEqual(output, input);
  assert.notEqual(output, input);
});

test("tokenRange spans only finite allowances from the supplied rows", () => {
  const rows = [
    row("unlimited", { unlimited: true }),
    row("low", { tokens: 100 }),
    row("missing", { tokens: null }),
    row("high", { tokens: 500 }),
    row("mid", { tokens: 250 }),
  ];
  assert.deepEqual(tokenRange(rows), { min: 100, max: 500 });
  assert.deepEqual(
    tokenRange([
      row("unlimited", { unlimited: true }),
      row("missing", { tokens: null }),
    ]),
    { min: null, max: null },
  );
  assert.deepEqual(tokenRange([]), { min: null, max: null });
});

test("tokenBarPercent scales from the view minimum to maximum", () => {
  const range = { min: 100, max: 500 };
  const finite = (tokens) => ({ unlimited: false, monthlyTokens: tokens });

  assert.equal(tokenBarPercent(finite(100), range), 0);
  assert.equal(tokenBarPercent(finite(300), range), 50);
  assert.equal(tokenBarPercent(finite(500), range), 100);
  assert.equal(tokenBarPercent(finite(50), range), 0);
  assert.equal(tokenBarPercent(finite(600), range), 100);
});

test("tokenBarPercent is null for unlimited or missing pricing", () => {
  const range = { min: 100, max: 500 };

  assert.equal(
    tokenBarPercent({ unlimited: true, monthlyTokens: null }, range),
    null,
  );
  assert.equal(
    tokenBarPercent({ blended: 0, monthlyTokens: null }, range),
    null,
  );
  assert.equal(
    tokenBarPercent({ unlimited: false, monthlyTokens: null }, range),
    null,
  );
  assert.equal(tokenBarPercent(null, range), null);
});

test("tokenBarPercent uses zero-width bars when finite values are equal", () => {
  const rows = [row("a", { tokens: 200 }), row("b", { tokens: 200 })];
  const range = tokenRange(rows);

  assert.deepEqual(range, { min: 200, max: 200 });
  assert.equal(
    tokenBarPercent({ unlimited: false, monthlyTokens: 200 }, range),
    0,
  );
});

test("intelligenceRange spans only finite scores from the supplied rows", () => {
  const rows = [
    row("low", { intelligence: 40 }),
    row("missing", { intelligence: null }),
    row("high", { intelligence: 70 }),
    row("mid", { intelligence: 55 }),
  ];
  assert.deepEqual(intelligenceRange(rows), { min: 40, max: 70 });
  assert.deepEqual(intelligenceRange([row("missing")]), {
    min: null,
    max: null,
  });
  assert.deepEqual(intelligenceRange([]), { min: null, max: null });
});

test("intelligenceBarPercent scales from the view minimum to maximum", () => {
  const range = { min: 40, max: 70 };

  assert.equal(intelligenceBarPercent(40, range), 0);
  assert.equal(intelligenceBarPercent(55, range), 50);
  assert.equal(intelligenceBarPercent(70, range), 100);
  assert.equal(intelligenceBarPercent(30, range), 0);
  assert.equal(intelligenceBarPercent(80, range), 100);
  assert.equal(intelligenceBarPercent(null, range), null);
});

test("intelligenceBarPercent uses zero-width bars when scores are equal", () => {
  const rows = [
    row("a", { intelligence: 50 }),
    row("b", { intelligence: 50 }),
  ];
  const range = intelligenceRange(rows);

  assert.deepEqual(range, { min: 50, max: 50 });
  assert.equal(intelligenceBarPercent(50, range), 0);
});

function widthSet(values) {
  return {
    equal(expected) {
      assert.equal(values.length, expected.length);
      values.forEach((value, index) => {
        assert.ok(
          Math.abs(value - expected[index]) < 1e-6,
          `width ${index}: ${value} != ${expected[index]}`,
        );
      });
    },
  };
}

test("resolveColumnWidths preserves base shares within bounds", () => {
  const columns = [
    { share: 20, min: 100 },
    { share: 30, min: 100, cap: 400 },
    { share: 50, min: 100, cap: 600 },
  ];
  assert.deepEqual(resolveColumnWidths(columns, 1000), [200, 300, 500]);
});

test("resolveColumnWidths redistributes capped space across uncapped columns", () => {
  const columns = [
    { share: 20 },
    { share: 30 },
    { share: 50, cap: 100 },
  ];
  widthSet(resolveColumnWidths(columns, 1000)).equal([360, 540, 100]);
});

test("resolveColumnWidths enforces minimum and maximum widths together", () => {
  const columns = [
    { share: 10, min: 150 },
    { share: 30, min: 100 },
    { share: 60, min: 100, cap: 400 },
  ];
  widthSet(resolveColumnWidths(columns, 1000)).equal([150, 450, 400]);
});

test("resolveColumnWidths handles zero width and proportional shares", () => {
  assert.deepEqual(resolveColumnWidths([{ share: 50 }, { share: 50 }], 0), [0, 0]);
  widthSet(
    resolveColumnWidths(
      [
        { share: 1 },
        { share: 1, cap: 100 },
      ],
      1000,
    ),
  ).equal([900, 100]);
});

test("unlimitedXFor pads the largest finite value linearly by 5%", () => {
  assert.equal(unlimitedXFor([100, 500], false), 525);
  assert.equal(unlimitedXFor([100, 500]), 525);
});

test("unlimitedXFor extends 5% of the log span in log mode", () => {
  const expected = 1000 * 10 ** 0.05;
  assert.ok(Math.abs(unlimitedXFor([100, 1000], true) - expected) < 1e-9);
});

test("unlimitedXFor falls back to linear padding when the log span is zero", () => {
  assert.equal(unlimitedXFor([], false), 1.05);
  assert.equal(unlimitedXFor([], true), 1.05);
  assert.equal(unlimitedXFor([500], true), 525);
  assert.equal(unlimitedXFor([500, 500], true), 525);
  assert.equal(unlimitedXFor([0, -5, 500], true), 525);
});

test("paretoFrontier keeps only non-dominated points, ordered left to right", () => {
  const frontier = paretoFrontier([
    { x: 1, y: 3 },
    { x: 2, y: 2 },
    { x: 3, y: 1 },
  ]);
  assert.deepEqual(
    frontier.map((point) => point.x),
    [1, 2, 3],
  );

  const dominated = paretoFrontier([
    { x: 2, y: 2 },
    { x: 2, y: 1 },
    { x: 1, y: 1 },
  ]);
  assert.deepEqual(dominated, [{ x: 2, y: 2 }]);

  assert.deepEqual(paretoFrontier([]), []);
  assert.deepEqual(
    paretoFrontier([
      { x: Number.NaN, y: 1 },
      { x: 1, y: 2 },
    ]),
    [{ x: 1, y: 2 }],
  );
});

test("median handles odd, even and empty inputs", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([3, 1, 2, 4]), 2.5);
  assert.equal(median([]), null);
});

test("niceCeil rounds up to a 1/2/5 boundary", () => {
  assert.equal(niceCeil(0), 1);
  assert.equal(niceCeil(1), 1);
  assert.equal(niceCeil(1.5), 2);
  assert.equal(niceCeil(6), 10);
  assert.equal(niceCeil(1000), 1000);
  assert.equal(niceCeil(7300), 10000);
});

test("formatting helpers render expected strings", () => {
  assert.equal(fmt.num(null), "–");
  assert.equal(fmt.num(3.14159, 2), "3.14");

  assert.equal(fmtBlended(null), "–");
  assert.equal(fmtBlended({ blended: 0 }), "$0");
  assert.equal(fmtBlended({ blended: 0.5 }), "$0.500");
  assert.equal(fmtBlended({ blended: 2 }), "$2.00");

  assert.equal(fmtTokens(null), "–");
  assert.equal(fmtTokens({ unlimited: true }), "∞");
  assert.equal(fmtTokens({ monthlyTokens: 500 }), "500M");
  assert.equal(fmtTokensValue(null), "–");
});

test("escapeHtml and badge escape their content and title", () => {
  assert.equal(escapeHtml('<a & "b">'), "&lt;a &amp; &quot;b&quot;&gt;");
  assert.equal(badge("x<y"), '<span class="badge">x&lt;y</span>');
  assert.equal(
    badge("bonus", { variant: "warn", title: "50% & up" }),
    '<span class="badge warn" title="50% &amp; up">bonus</span>',
  );
});

test("promoBadge shows future promos and hides expired ones", () => {
  const future = promoBadge({
    promo: { startsAt: "2999-01-01T00:00:00Z", factor: 2 },
  });
  assert.match(future, /class="badge warn"/);
  assert.match(future, />bonus</);
  assert.match(future, /50% off until/);

  assert.match(
    promoBadge({ promo: { startsAt: "2999-01-01T00:00:00Z", factor: 4 } }),
    /75% off until/,
  );
  assert.equal(
    promoBadge({ promo: { startsAt: "2000-01-01T00:00:00Z", factor: 2 } }),
    "",
  );
  assert.equal(promoBadge({ promo: null }), "");
});

test("creator colours are deterministic and distinct", () => {
  const models = Array.from({ length: 12 }, (_, index) => ({
    creator: `Creator ${index}`,
  }));

  refreshCreatorColors(models);
  const colours = models.map((model) => colorFor(model.creator));
  assert.equal(new Set(colours).size, 12);

  const first = colorFor("Creator 0");
  refreshCreatorColors(models);
  assert.equal(colorFor("Creator 0"), first);
  assert.equal(colorFor(null), "#9aa4b2");
  assert.equal(colorFor("Unknown Creator"), "#9aa4b2");
});
