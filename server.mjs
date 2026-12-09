import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, ROOT } from "./lib/env.mjs";
import { fetchGoData, readGoCache, writeGoCache } from "./lib/goLimits.mjs";
import { AA_CACHE_VERSION, fetchAaModels, readAaCache, writeAaCache } from "./lib/aaModels.mjs";
import { buildDashboard } from "./lib/match.mjs";

const cfg = loadConfig();
const PUBLIC_DIR = path.join(ROOT, "public");

const state = {
  dashboard: null,
  refreshing: null,
  refreshingForce: false,
};

/** Last successfully parsed OpenCode Go docs payload, restored from disk at startup. */
const cachedGo = readGoCache();
let lastGo = {
  models: cachedGo?.models ?? [],
  fetchedAt: cachedGo?.fetchedAt ?? null,
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

/**
 * Load the OpenCode Go model list. The on-disk cache is reused at startup; only
 * an explicit refresh fetches a new copy, and a missing or empty cache forces
 * one fetch so the dashboard always has something to show.
 *
 * @returns {Promise<{ models: Array, fetchedAt: string|null, fromCache: boolean, warnings: string[] }>}
 */
async function loadGo(force) {
  const warnings = [];
  let models = lastGo.models;
  let fetchedAt = lastGo.fetchedAt;
  let fetchedLive = false;

  if (force || models.length === 0) {
    try {
      const parsed = await fetchGoData({
        modelsUrl: cfg.GO_MODELS_URL,
        docsUrl: cfg.GO_DOCS_URL,
      });
      if (parsed.warning) warnings.push(parsed.warning);
      const cache = writeGoCache(parsed.models, {
        source: cfg.GO_MODELS_URL,
        docs: cfg.GO_DOCS_URL,
      });
      models = parsed.models;
      fetchedAt = cache.fetchedAt;
      fetchedLive = true;
      lastGo = { models, fetchedAt };
    } catch (err) {
      warnings.push(`Could not load OpenCode Go data: ${err.message}`);
    }
  }

  return {
    models,
    fetchedAt,
    fromCache: !fetchedLive && models.length > 0,
    warnings,
  };
}

/**
 * Load the Artificial Analysis catalogue. Like the Go list, the on-disk cache
 * is reused until an explicit refresh, a benchmark-suite version mismatch, or
 * no usable cache exists.
 *
 * @returns {Promise<{ models: Array, fetchedAt: string|null, tier: string|null, fromCache: boolean, warnings: string[] }>}
 */
async function loadAa(force) {
  const warnings = [];
  const cached = readAaCache();
  const cacheIsCurrent = cached?.version === AA_CACHE_VERSION;
  let aa = cached ?? { models: [], fetchedAt: null, tier: null };
  let fromCache = Boolean(cached);

  if (!cfg.AA_API_KEY) {
    // A cached catalogue is still usable without a key; only warn when there is
    // nothing to show, so the banner does not claim benchmark data is missing.
    if (!aa.models?.length) {
      warnings.push(
        "No AA_API_KEY configured. Showing OpenCode Go models without benchmark data.",
      );
    }
  } else if (!force && cacheIsCurrent) {
    fromCache = true;
  } else {
    try {
      const { models, tier } = await fetchAaModels(cfg.AA_BASE_URL, cfg.AA_API_KEY);
      aa = writeAaCache(models, { tier });
      fromCache = false;
    } catch (err) {
      if (cached?.models?.length) {
        fromCache = true;
        warnings.push(
          `Artificial Analysis fetch failed (${err.message}). Using cached data from ${cached.fetchedAt}.`,
        );
        aa = cached;
      } else {
        aa = { models: [], fetchedAt: null, tier: null };
        warnings.push(`Artificial Analysis fetch failed: ${err.message}`);
      }
    }
  }

  return {
    models: aa.models ?? [],
    fetchedAt: aa.fetchedAt ?? null,
    tier: aa.tier ?? null,
    fromCache,
    warnings,
  };
}

/** Build the dashboard from both sources, including warnings and AA config. */
async function refresh({ force = false } = {}) {
  const [go, aa] = await Promise.all([loadGo(force), loadAa(force)]);

  state.dashboard = buildDashboard(go.models, aa.models, {
    aaFetchedAt: aa.fetchedAt,
    aaFromCache: aa.fromCache,
    aaTier: aa.tier,
    goDocsFetchedAt: go.fetchedAt,
    goDocsFromCache: go.fromCache,
    aaConfigured: Boolean(cfg.AA_API_KEY),
    warnings: [...go.warnings, ...aa.warnings],
  });
  return state.dashboard;
}

/** Coalesce concurrent refreshes into one in-flight promise. */
function refreshOnce({ force = false } = {}) {
  if (state.refreshing) {
    // A forced request that lands on a non-forced refresh must not be dropped:
    // wait for that one, then fetch.
    if (!force || state.refreshingForce) return state.refreshing;
    return state.refreshing.then(() => refreshOnce({ force: true }));
  }

  state.refreshingForce = force;
  state.refreshing = refresh({ force }).finally(() => {
    state.refreshing = null;
    state.refreshingForce = false;
  });
  return state.refreshing;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = path.resolve(PUBLIC_DIR, rel);

  const insidePublic =
    target === PUBLIC_DIR || target.startsWith(PUBLIC_DIR + path.sep);
  if (!insidePublic) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(target)] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (url.pathname === "/api/dashboard") {
      if (!state.dashboard) await refreshOnce({});
      return sendJson(res, 200, state.dashboard);
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      const dashboard = await refreshOnce({ force: true });
      return sendJson(res, 200, dashboard);
    }

    if (url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true });
    }

    return serveStatic(req, res, url.pathname);
  } catch (err) {
    return sendJson(res, 500, { error: String(err?.message ?? err) });
  }
});

/** "from cache" / "fetched live" / "unavailable" for the startup log. */
function describeSource(fromCache, available) {
  if (!available) return "unavailable";
  return fromCache ? "from cache" : "fetched live";
}

function describeGo(dash) {
  return describeSource(dash.goDocsFromCache, dash.counts.go > 0);
}

function describeAa(dash) {
  if (!dash.aaConfigured) {
    return dash.aaFetchedAt
      ? "from cache — no API key"
      : "not fetched — no API key";
  }
  return describeSource(dash.aaFromCache, Boolean(dash.aaFetchedAt));
}

server.listen(cfg.PORT, async () => {
  const url = `http://localhost:${cfg.PORT}`;
  console.log(`OpenCode Go · Artificial Analysis dashboard: ${url}`);
  if (!cfg.AA_API_KEY) {
    console.warn(
      "  ! AA_API_KEY is not set — benchmark data will only come from cache.",
    );
  }
  try {
    const dash = await refreshOnce({});
    console.log(`  Go data ${describeGo(dash)}`);
    console.log(
      `  Loaded ${dash.counts.matched}/${dash.counts.go} Go chat models with benchmark data (AA data ${describeAa(dash)})`,
    );
    console.log(`  Pricing (effective) available for ${dash.counts.priced} models`);
    if (dash.counts.skippedNonChat) {
      const detail = Object.entries(dash.counts.skippedByType ?? {})
        .map(([type, count]) => `${count} ${type}`)
        .join(", ");
      console.log(
        `  Excluded ${dash.counts.skippedNonChat} non-chat model(s)` +
          (detail ? ` (${detail})` : ""),
      );
    }
    for (const w of dash.warnings) console.warn(`  ! ${w}`);
  } catch (err) {
    console.error(`  ! Startup refresh failed: ${err.message}`);
  }
});
