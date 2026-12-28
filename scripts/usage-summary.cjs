function normalizeModelName(m) {
  const name = String(m || "unknown").trim();
  const slash = name.lastIndexOf("/");
  return slash >= 0 ? name.slice(slash + 1).trim() : name;
}

function formatTokens(tok) {
  const n = Number(tok || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

function formatCost(cost, unpricedTokens = 0, pricedTokens = 0) {
  if (unpricedTokens > 0 && !pricedTokens) return "未定价";
  return (unpricedTokens > 0 ? "≥" : "") + "$" + cost.toFixed(2);
}

function usageDay(date) {
  const pad = n => String(n).padStart(2, "0");
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}

// 配额和用量分别刷新，只能用用量自己的时间判断归属日。
function isCurrentUsage(stats, now = new Date()) {
  return Number.isFinite(stats?.fetchedAt) && stats.fetchedAt <= now.getTime()
    && usageDay(new Date(stats.fetchedAt)) === usageDay(now)
    && (!stats.asOfDay || stats.asOfDay === usageDay(now));
}

function summarizeUsage(scan, now = new Date()) {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const allEntries = scan.entries.filter(e => Number.isFinite(e.ts) && e.ts >= 0 && e.ts < tomorrow);
  const unpricedModels = [...new Set(allEntries.filter(e => e.cost === null).map(e => e.model))];
  function empty(name) { return { name, tokens: 0, cost: 0, pricedTokens: 0, unpricedTokens: 0 }; }
  function add(target, entry) {
    target.tokens += entry.total;
    target.cost += entry.cost ?? 0;
    target[entry.cost === null ? "unpricedTokens" : "pricedTokens"] += entry.total;
  }
  function display(item, total) {
    return { ...item, tokensFormatted: formatTokens(item.tokens),
      costFormatted: formatCost(item.cost, item.unpricedTokens, item.pricedTokens),
      percent: total > 0 ? Number((item.tokens / total * 100).toFixed(1)) : 0 };
  }
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  function aggregate(entries, startTs = 0) {
    const total = empty("全部"), providersMap = new Map(), modelsMap = new Map();
    let totalInput = 0, totalOutput = 0, totalCache = 0, totalCacheWrite = 0;
    for (const e of entries) {
      if (e.ts < startTs) continue;
      add(total, e);
      totalInput += e.input; totalOutput += e.output; totalCache += e.cache;
      totalCacheWrite += e.cacheWrite || 0;
      const engine = String(e.engine || "other").toUpperCase();
      if (!providersMap.has(engine)) providersMap.set(engine, { ...empty(engine), models: new Map() });
      const provider = providersMap.get(engine);
      add(provider, e);
      if (!provider.models.has(e.model)) provider.models.set(e.model, empty(e.model));
      add(provider.models.get(e.model), e);
      if (!modelsMap.has(e.model)) modelsMap.set(e.model, { ...empty(e.model), providers: new Set() });
      const model = modelsMap.get(e.model);
      add(model, e); model.providers.add(engine);
    }
    const allModels = [...modelsMap.values()].map(m => ({ ...display(m, total.tokens), providers: [...m.providers] }))
      .sort((a,b) => b.tokens - a.tokens);
    const providers = [...providersMap.values()].map(p => ({ ...display(p, total.tokens), modelCount: p.models.size,
      models: [...p.models.values()].map(m => display(m, p.tokens)).sort((a,b) => b.tokens - a.tokens) }))
      .sort((a,b) => b.tokens - a.tokens);
    providers.unshift({ ...display(total, total.tokens), isAll: true, modelCount: allModels.length, models: allModels });
    return { totalTokens: total.tokens, totalTokensFormatted: formatTokens(total.tokens),
      totalCost: total.cost, totalCostFormatted: formatCost(total.cost, total.unpricedTokens, total.pricedTokens),
      unpricedTokens: total.unpricedTokens, pricedTokens: total.pricedTokens,
      totalInput, totalOutput, totalCache, totalCacheWrite, totalModels: allModels.length,
      cacheHitRate: totalInput + totalCache > 0 ? Number((totalCache / (totalInput + totalCache) * 100).toFixed(1)) : 0,
      providers, allModels };
  }

  const heatmap = {};
  for (const e of allEntries) {
    const dayStr = usageDay(new Date(e.ts));
    if (!heatmap[dayStr]) heatmap[dayStr] = empty(dayStr);
    add(heatmap[dayStr], e);
    heatmap[dayStr].costFormatted = formatCost(heatmap[dayStr].cost, heatmap[dayStr].unpricedTokens, heatmap[dayStr].pricedTokens);
  }

  return {
    today: aggregate(allEntries, todayStart),
    week: aggregate(allEntries, weekStart),
    month: aggregate(allEntries, monthStart),
    all: aggregate(allEntries, 0),
    heatmap,
    source: scan.source,
    pricing: { ...scan.pricing, unpricedModels, aggregated: allEntries.some(e => e.aggregated) },
    warnings: scan.warnings,
    asOfDay: usageDay(now),
    fetchedAt: now.getTime()
  };
}

function validCount(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function hostEntry(row) {
  const ts = Date.parse(row.bucket + "T00:00:00");
  if (!Number.isFinite(ts) || usageDay(new Date(ts)) !== row.bucket ||
      ![row.input, row.output, row.cacheRead, row.cacheWrite].every(validCount) ||
      typeof row.engine !== "string" || typeof row.model !== "string") {
    throw new Error("宿主用量格式无效");
  }
  // 宿主已将缓存读写从 input 拆出，推理包含在 output 中。插件的输入栏含缓存写入。
  const input = row.input + row.cacheWrite;
  return { ts, aggregated: true, engine: row.engine, model: normalizeModelName(row.model), input,
    output: row.output, cache: row.cacheRead, cacheWrite: row.cacheWrite,
    total: input + row.output + row.cacheRead, cost: Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null };
}

async function readHostUsage(api, readSupplements, now = new Date(), isActive = () => true) {
  function checkActive() {
    if (!isActive()) throw new Error("用量刷新已取消");
  }
  const today = usageDay(now);
  await api.refresh();
  function query(from) {
    checkActive();
    return api.query({ from, to: today, bucket: "day" });
  }
  const head = await query(today);
  const history = head.firstDay && head.firstDay < today ? await query(head.firstDay) : head;
  checkActive();
  const entries = history.rows.map(hostEntry);
  const engines = new Set(entries.map(e => e.engine.toLowerCase()));
  const warnings = [];
  const pricing = { source: "ccgui" };
  try {
    const extra = await readSupplements();
    const supplemental = extra.entries.filter(e => !engines.has(e.engine.toLowerCase()));
    if (supplemental.some(e => !Number.isFinite(e.ts) || typeof e.model !== "string" ||
        ![e.input, e.output, e.cache, e.total, e.cacheWrite ?? 0].every(validCount) ||
        !(e.cost === null || (Number.isFinite(e.cost) && e.cost >= 0)))) {
      throw new Error("补充用量字段无效");
    }
    for (const entry of supplemental) entries.push(entry);
    if (extra.pricing) pricing.supplements = extra.pricing;
  } catch {
    warnings.push("TokenTracker 读取失败，仅显示 CC GUI 统计的用量。");
  }
  checkActive();
  return { entries, source: "ccgui", warnings, pricing };
}

module.exports = { normalizeModelName, formatCost, usageDay, isCurrentUsage, summarizeUsage, readHostUsage };
