const fs = require("fs");
const path = require("path");
const https = require("https");
const zlib = require("zlib");
const SNAPSHOT = require("./pricing-snapshot.json");
const PRICE_URL = "https://models.dev/api.json";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const PROVIDERS = ["openai", "anthropic", "google", "deepseek", "zai", "zhipuai", "moonshotai", "xai", "minimax", "mistral"];
const validRate = n => typeof n === "number" && Number.isFinite(n) && n >= 0;

function cleanCost(value) {
  if (!value || !validRate(value.input) || !validRate(value.output)) return null;
  const result = { input: value.input, output: value.output };
  for (const key of ["cache_read", "cache_write"]) if (validRate(value[key])) result[key] = value[key];
  const tiers = (Array.isArray(value.tiers) ? value.tiers : []).flatMap(t => {
    const cost = cleanCost({ ...t, tiers: [] });
    return cost && t.tier?.type === "context" && validRate(t.tier.size)
      ? [{ ...cost, tier: { type: "context", size: t.tier.size } }] : [];
  });
  if (tiers.length) result.tiers = tiers.sort((a, b) => a.tier.size - b.tier.size);
  return result;
}

function parseCatalog(data) {
  const models = {};
  for (const provider of PROVIDERS) {
    for (const [id, model] of Object.entries(data?.[provider]?.models || {})) {
      const cost = cleanCost(model.cost);
      if (!cost) continue;
      const modes = {};
      for (const [mode, detail] of Object.entries(model.experimental?.modes || {})) {
        const modeCost = cleanCost(detail.cost);
        if (modeCost) modes[mode] = modeCost;
      }
      models[provider + "/" + id] = { provider, cost, modes };
    }
  }
  // Reject an error page, empty catalog or incompatible schema before replacing a good cache.
  if (!Object.keys(models).some(k => k.startsWith("openai/")) ||
      !Object.keys(models).some(k => k.startsWith("anthropic/"))) throw new Error("Invalid pricing catalog");
  return models;
}

function downloadCatalog() {
  return new Promise((resolve, reject) => {
    const request = https.get(PRICE_URL, { headers: { "User-Agent": "CCGUI-ai-quota-monitor/0.7.4", Accept: "application/json", "Accept-Encoding": "gzip" } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error("Price HTTP " + response.statusCode)); return; }
      const body = response.headers["content-encoding"] === "gzip" ? response.pipe(zlib.createGunzip()) : response;
      const chunks = [];
      let length = 0;
      body.on("data", chunk => {
        length += chunk.length;
        if (length > 16 * 1024 * 1024) request.destroy(new Error("Pricing response too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      body.on("error", reject);
      body.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (err) { reject(err); }
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error("Pricing request timed out")), 12000);
    request.on("close", () => clearTimeout(deadline));
    request.on("error", reject);
  });
}

async function loadPricing({ homeDir, forcePricing = false, fetchPrices = downloadCatalog, nowMs = Date.now() }) {
  const file = path.join(homeDir, ".ccgui-next", "plugin-data", "ai-quota-monitor", "pricing-v1.json");
  let cached, catalog, syncFailed = false, cacheWriteFailed = false;
  try {
    cached = JSON.parse(fs.readFileSync(file, "utf8"));
    catalog = parseCatalog(cached.data);
    if (!Number.isFinite(cached.fetchedAt) || cached.fetchedAt > nowMs) throw new Error("Invalid cache date");
  } catch (_) { cached = null; catalog = null; }
  if (forcePricing || !cached || nowMs - cached.fetchedAt >= CACHE_TTL) {
    try {
      const data = await fetchPrices();
      catalog = parseCatalog(data);
      cached = { fetchedAt: nowMs, data };
      const temporary = file + "." + process.pid + ".tmp";
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify(cached), { mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (_) {
        cacheWriteFailed = true;
        try { fs.unlinkSync(temporary); } catch (_) {}
      }
    } catch (_) { syncFailed = true; }
  }
  return {
    models: { ...SNAPSHOT.models, ...(catalog || {}) },
    nowMs,
    info: {
      source: catalog ? "models.dev" : "bundled-official-snapshot",
      fetchedAt: cached?.fetchedAt || null,
      verifiedAt: SNAPSHOT.verifiedAt,
      syncFailed,
      cacheWriteFailed,
      notice: syncFailed ? (catalog ? "价格同步失败，暂用上次缓存。" : "价格同步失败，暂用已核验的内置价格。")
        : cacheWriteFailed ? "价格已同步，但缓存保存失败。" : "价格已同步，每 24 小时自动更新；手动刷新会立即同步。",
    },
  };
}

function resolvePrice(pricing, model) {
  const id = String(model || "").trim().toLowerCase();
  if (pricing.models[id]) return pricing.models[id];
  const bare = id.slice(id.lastIndexOf("/") + 1);
  const candidates = [bare, bare.replace(/-\d{8}$|-\d{4}-\d{2}-\d{2}$/, "")];
  if (!pricing.aliases) {
    pricing.aliases = new Map();
    for (const [key, value] of Object.entries(pricing.models)) {
      const alias = key.slice(key.indexOf("/") + 1);
      // A bare model name may be served by several providers. Keep the first
      // deterministic provider entry so users get a useful estimate instead
      // of "unpriced" whenever the source log omitted the provider prefix.
      if (!pricing.aliases.has(alias)) pricing.aliases.set(alias, value);
    }
  }
  for (const candidate of candidates) {
    if (pricing.aliases.has(candidate)) return pricing.aliases.get(candidate);
  }
  return null;
}

function estimateCost(pricing, entry) {
  const model = resolvePrice(pricing, entry.model);
  if (!model) return null;
  let rates = model.cost;
  // Hourly buckets do not retain per-request context sizes, so use base rates for them.
  if (!entry.aggregated || entry.contextTokens) {
    const context = entry.contextTokens || entry.input + entry.cache;
    for (const tier of rates.tiers || []) if (context > tier.tier.size) rates = tier;
  }
  const service = model.provider === "openai" && entry.serviceTier === "priority" ? "fast" : entry.serviceTier;
  if (service && !["default", "auto", "standard"].includes(service)) {
    // OpenAI publishes no fast price for these older models above 272K input.
    if (service === "fast" && /(?:^|\/)gpt-5\.[45]$/.test(entry.model) &&
        (entry.contextTokens || (!entry.aggregated && entry.input + entry.cache)) > 272000) return null;
    if (service === "ultrafast" && /(?:^|\/)gpt-6\.2-(astra|sol)$/.test(entry.model)) {
      const multiplier = (pricing.nowMs ?? Date.now()) < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
      rates = Object.fromEntries(Object.entries(rates).filter(([k]) => k !== "tiers").map(([k,v]) => [k, typeof v === "number" ? v * multiplier : v]));
    } else {
      const mode = model.modes?.[service];
      if (!mode) return null;
      // Preserve the documented long-context multiplier when a mode only supplies base rates.
      rates = Object.fromEntries(["input", "output", "cache_read", "cache_write"].map(key => [key,
        validRate(mode[key]) && validRate(rates[key]) && model.cost[key] > 0
          ? mode[key] * rates[key] / model.cost[key] : mode[key]]));
    }
  }
  const write = entry.cacheWrite || 0, longWrite = entry.cacheWriteLong || 0;
  if (longWrite > write || write > entry.input) return null;
  const components = [[Math.max(0, entry.input - write), rates.input], [entry.output, rates.output],
    [entry.cache, rates.cache_read], [Math.max(0, write - longWrite), rates.cache_write]];
  // Anthropic 1h = 2x base input; OpenAI 12h = 2x its 30m write rate.
  components.push([longWrite, model.provider === "anthropic" ? rates.input * 2
    : model.provider === "openai" && validRate(rates.cache_write) ? rates.cache_write * 2 : undefined]);
  let cost = 0;
  for (const [tokens, rate] of components) {
    if (!tokens) continue;
    if (!validRate(rate)) return null;
    cost += tokens * rate / 1e6;
  }
  return model.provider === "anthropic" && entry.inferenceGeo === "us" ? cost * 1.1 : cost;
}

function formatCost(cost, unpricedTokens = 0, pricedTokens = 0) {
  if (unpricedTokens > 0 && !pricedTokens) return "未定价";
  return (unpricedTokens > 0 ? "≥" : "") + "$" + cost.toFixed(2);
}

module.exports = { loadPricing, estimateCost, formatCost, parseCatalog, resolvePrice };
