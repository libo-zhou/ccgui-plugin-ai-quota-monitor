/**
 * Local AI Token Usage Scanner & Aggregator
 * Uses TokenTracker when installed, otherwise reads legacy ledgers and native
 * Codex / Claude session logs without requiring SQLite or TokenTracker.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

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

async function syncTokenTracker(home) {
  const syncFile = path.join(home, ".tokentracker", "tracker", "app", "src", "commands", "sync.js");
  if (!fs.existsSync(syncFile)) return;

  const throttlePath = path.join(home, ".tokentracker", "tracker", "sync.throttle");
  const now = Date.now();
  let lastSync = 0;
  try {
    lastSync = Number(fs.readFileSync(throttlePath, "utf8")) || 0;
  } catch (_) {}

  // 3 秒防抖，避免插件并发或连续快速点击时重复同步
  if (now - lastSync < 3000) return;

  try {
    try { fs.writeFileSync(throttlePath, String(now), "utf8"); } catch (_) {}
    const { cmdSync } = require(syncFile);
    await cmdSync(["--auto"], { env: process.env });
  } catch (_) {
    // 即使同步锁占用或失败，依然能降级读取最新已有的 core.json
  }
}

async function scanTokenTrackerBuckets(home) {
  const ttBase = path.join(home, ".tokentracker", "tracker", "cursor-store-v2", "generations");
  const syncFile = path.join(home, ".tokentracker", "tracker", "app", "src", "commands", "sync.js");
  if (!fs.existsSync(ttBase) && !fs.existsSync(syncFile)) return null;

  // 插件拉取时触发 TokenTracker 增量同步（涵盖 CodeBuddy、Codex、OMP、WorkBuddy、Claude 等全部 Agent）
  await syncTokenTracker(home);

  if (!fs.existsSync(ttBase)) return null;

  try {
    const dirs = fs.readdirSync(ttBase)
      .filter(d => d.startsWith("gen-"))
      .sort((a, b) => {
        const tsA = Number(a.split("-")[1]) || 0;
        const tsB = Number(b.split("-")[1]) || 0;
        return tsA - tsB;
      });
    if (!dirs.length) return null;

    let corePath = null;
    for (let i = dirs.length - 1; i >= 0; i--) {
      const d = path.join(ttBase, dirs[i]);
      const candidates = ["core-v3.json", "core-v2.json", "core.json"];
      for (const c of candidates) {
        const p = path.join(d, c);
        if (fs.existsSync(p)) {
          corePath = p;
          break;
        }
      }
      if (!corePath) {
        try {
          const match = fs.readdirSync(d).find(f => f.startsWith("core") && f.endsWith(".json"));
          if (match) corePath = path.join(d, match);
        } catch (_) {}
      }
      if (corePath) break;
    }

    if (!corePath) return null;

    const core = JSON.parse(fs.readFileSync(corePath, "utf8"));
    const buckets = core.hourly?.buckets;
    if (!buckets || typeof buckets !== "object" || !Object.keys(buckets).length) return null;

    // Load TokenTracker official computeRowCost
    let computeRowCost = null;
    try {
      const pMod = require(path.join(home, ".tokentracker", "tracker", "app", "src", "lib", "pricing"));
      if (typeof pMod.computeRowCost === "function") {
        computeRowCost = pMod.computeRowCost;
        if (typeof pMod.ensurePricingLoaded === "function") {
          await pMod.ensurePricingLoaded();
        }
      }
    } catch (_) {}

    const pricingFile = path.join(home, ".tokentracker", "cache", "pricing.json");
    const pricing = fs.existsSync(pricingFile) ? JSON.parse(fs.readFileSync(pricingFile, "utf8")) : {};

    function fallbackCost(model, inp, out, cache) {
      const m = String(model || "").toLowerCase();
      let p = pricing[m];
      if (!p) {
        for (const [k, v] of Object.entries(pricing)) {
          if (k.toLowerCase() === m || k.toLowerCase().endsWith("/" + m)) { p = v; break; }
        }
      }
      p = p || { input_cost_per_token: 1.5e-6, output_cost_per_token: 5e-6, cache_read_input_token_cost: 0.3e-6 };
      return (inp * (p.input_cost_per_token || 1.5e-6)) +
             (out * (p.output_cost_per_token || 5e-6)) +
             (cache * (p.cache_read_input_token_cost || (p.input_cost_per_token ? p.input_cost_per_token * 0.1 : 0.3e-6)));
    }

    const mergedBuckets = { ...buckets };
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const todayStartIso = new Date(todayStart).toISOString();
    const weekStartIso = new Date(todayStart - ((now.getDay() + 6) % 7) * 86400000).toISOString();
    const monthStartIso = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

    function aggregateBuckets(startIso) {
      let totalTok = 0, totalCost = 0, totalIn = 0, totalOut = 0, totalCache = 0;
      const pMap = {}, mMap = {};

      for (const [key, b] of Object.entries(mergedBuckets)) {
        const [provider, rawModel, ts] = key.split("|");
        const model = normalizeModelName(rawModel);
        if (!startIso || ts >= startIso) {
          const t = b.totals || {};
          const tok = t.total_tokens || 0;
          const inp = t.input_tokens || 0;
          const out = t.output_tokens || 0;
          const cache = t.cached_input_tokens || 0;

          let cost = 0;
          if (computeRowCost) {
            cost = computeRowCost({ ...t, model, source: provider });
          } else {
            cost = fallbackCost(model, inp, out, cache);
          }

          totalTok += tok;
          totalCost += cost;
          totalIn += inp;
          totalOut += out;
          totalCache += cache;

          const pKey = String(provider || "OTHER").toUpperCase();
          if (!pMap[pKey]) pMap[pKey] = { name: pKey, tokens: 0, cost: 0, models: new Set(), modelsMap: {} };
          pMap[pKey].tokens += tok;
          pMap[pKey].cost += cost;
          pMap[pKey].models.add(model);
          if (!pMap[pKey].modelsMap[model]) pMap[pKey].modelsMap[model] = { tokens: 0, cost: 0 };
          pMap[pKey].modelsMap[model].tokens += tok;
          pMap[pKey].modelsMap[model].cost += cost;

          const mKey = String(model || "unknown");
          if (!mMap[mKey]) mMap[mKey] = { name: mKey, tokens: 0, cost: 0, providers: new Set() };
          mMap[mKey].tokens += tok;
          mMap[mKey].cost += cost;
          mMap[mKey].providers.add(pKey);
        }
      }

      const allModels = Object.values(mMap).map(m => ({
        name: m.name,
        tokens: m.tokens,
        tokensFormatted: formatTokens(m.tokens),
        cost: m.cost,
        costFormatted: "$" + m.cost.toFixed(2),
        percent: totalTok > 0 ? Number(((m.tokens / totalTok) * 100).toFixed(1)) : 0,
        providers: [...m.providers]
      })).sort((a, b) => b.tokens - a.tokens);

      const providers = Object.values(pMap).map(p => {
        const pModels = Object.entries(p.modelsMap).map(([mName, mData]) => ({
          name: mName,
          tokens: mData.tokens,
          tokensFormatted: formatTokens(mData.tokens),
          cost: mData.cost,
          costFormatted: "$" + mData.cost.toFixed(2),
          percent: p.tokens > 0 ? Number(((mData.tokens / p.tokens) * 100).toFixed(1)) : 0
        })).sort((a, b) => b.tokens - a.tokens);

        return {
          name: p.name,
          tokens: p.tokens,
          tokensFormatted: formatTokens(p.tokens),
          cost: p.cost,
          costFormatted: "$" + p.cost.toFixed(2),
          percent: totalTok > 0 ? Number(((p.tokens / totalTok) * 100).toFixed(2)) : 0,
          modelCount: p.models.size,
          models: pModels
        };
      }).sort((a, b) => b.tokens - a.tokens);

      // 全部汇总卡片
      providers.unshift({
        name: "全部",
        isAll: true,
        tokens: totalTok,
        tokensFormatted: formatTokens(totalTok),
        cost: totalCost,
        costFormatted: "$" + totalCost.toFixed(2),
        percent: 100.0,
        modelCount: Object.keys(mMap).length,
        models: allModels
      });

      return {
        totalTokens: totalTok,
        totalTokensFormatted: formatTokens(totalTok),
        totalCost: Number(totalCost.toFixed(2)),
        totalCostFormatted: "$" + totalCost.toFixed(2),
        totalInput: totalIn,
        totalOutput: totalOut,
        totalCache: totalCache,
        totalModels: Object.keys(mMap).length,
        cacheHitRate: (totalIn + totalCache) > 0 ? Number(((totalCache / (totalIn + totalCache)) * 100).toFixed(1)) : 0,
        providers,
        allModels
      };
    }

    const heatmap = {};
    for (const [key, b] of Object.entries(mergedBuckets)) {
      const [provider, rawModel, ts] = key.split("|");
      const model = normalizeModelName(rawModel);
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, "0");
      const dayStr = !isNaN(d.getTime())
        ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        : ts.slice(0, 10);
      if (!heatmap[dayStr]) heatmap[dayStr] = { tokens: 0, cost: 0 };
      const tok = b.totals?.total_tokens || 0;
      const inp = b.totals?.input_tokens || 0;
      const out = b.totals?.output_tokens || 0;
      const cache = b.totals?.cached_input_tokens || 0;
      let cost = 0;
      if (computeRowCost) {
        cost = computeRowCost({ ...b.totals, model, source: provider });
      } else {
        cost = fallbackCost(model, inp, out, cache);
      }
      heatmap[dayStr].tokens += tok;
      heatmap[dayStr].cost += cost;
    }

    return {
      today: aggregateBuckets(todayStartIso),
      week: aggregateBuckets(weekStartIso),
      month: aggregateBuckets(monthStartIso),
      all: aggregateBuckets(null),
      heatmap,
      source: "tokentracker-plus-live",
      fetchedAt: Date.now()
    };
  } catch (err) {
    return null;
  }
}

function tokenNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function codexCounters(usage) {
  return ["input_tokens", "output_tokens", "cached_input_tokens"].map(k => tokenNumber(usage?.[k]));
}

function sessionKey(engine, id) {
  return JSON.stringify([engine, id]);
}

async function scanNativeSessions(home, env, indexedFiles, warnings) {
  const files = new Map();
  function addFile(file, engine, sessionId) {
    if (!file.endsWith(".jsonl")) return;
    try {
      files.set(fs.realpathSync(file), { engine, sessionId });
    } catch (err) {
      if (err.code !== "ENOENT") warnings.add("部分本地会话文件无法读取，统计可能不完整。");
    }
  }
  function walk(dir, engine) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, engine);
        else if (entry.isFile()) addFile(file, engine);
      }
    } catch (err) {
      if (err.code !== "ENOENT") warnings.add("部分本地会话目录无法读取，统计可能不完整。");
    }
  }
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  walk(path.join(codexHome, "sessions"), "codex");
  walk(path.join(codexHome, "archived_sessions"), "codex");
  walk(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"), "claude");
  for (const file of indexedFiles) addFile(file.file_path, file.engine, file.session_id);

  const entries = [];
  const coveredSessions = new Set();
  const seen = new Set();
  for (const [file, metadata] of files) {
    let id = metadata.sessionId || path.basename(file, ".jsonl");
    let model = "unknown";
    let previous = [0, 0, 0];
    const input = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch (_) { continue; } // Includes an unfinished live tail.
        if (!record || typeof record !== "object") continue;
        const payload = record.payload || {};
        let usage, keys, counters;
        if (metadata.engine === "codex") {
          if (record.type === "session_meta") { id = payload.id || id; continue; }
          if (record.type === "turn_context") { model = payload.model || model; continue; }
          if (record.type === "token_usage_record" && payload.usage) {
            usage = payload.usage;
            const cumulative = payload.thread_token_usage;
            if (cumulative) previous = codexCounters(cumulative);
            keys = ["codex:response:" + (payload.response_id || JSON.stringify([id, record.timestamp, usage]))];
            if (cumulative) keys.push("codex:total:" + JSON.stringify([id, ...previous]));
            counters = codexCounters(usage);
          } else if (record.type === "event_msg" && payload.type === "token_count" && payload.info) {
            const info = payload.info;
            if (info.total_token_usage) {
              const total = codexCounters(info.total_token_usage);
              keys = ["codex:total:" + JSON.stringify([id, ...total])];
              const reset = total.some((n, i) => n < previous[i]);
              counters = reset ? codexCounters(info.last_token_usage || info.total_token_usage)
                : total.map((n, i) => n - previous[i]);
              previous = total;
            } else if (info.last_token_usage) {
              counters = codexCounters(info.last_token_usage);
              keys = ["codex:last:" + JSON.stringify([id, record.timestamp, ...counters])];
            }
          }
          if (!counters) continue;
          // Cached input is already included in Codex input_tokens; reasoning is in output_tokens.
          counters = [Math.max(0, counters[0] - counters[2]), counters[1], counters[2]];
        } else {
          const message = record.message;
          if (message?.role !== "assistant" || !message.usage) continue;
          id = record.sessionId || id;
          model = message.model || "unknown";
          usage = message.usage;
          counters = [tokenNumber(usage.input_tokens) + tokenNumber(usage.cache_creation_input_tokens),
            tokenNumber(usage.output_tokens), tokenNumber(usage.cache_read_input_tokens)];
          // Claude may store the same assistant usage on multiple content blocks.
          keys = ["claude:" + JSON.stringify([id, message.id || record.uuid || record.timestamp, record.requestId])];
        }
        const ts = typeof record.timestamp === "number" ? record.timestamp : Date.parse(record.timestamp);
        if (!Number.isFinite(ts) || !counters || counters[0] + counters[1] + counters[2] <= 0) continue;
        coveredSessions.add(sessionKey(metadata.engine, id));
        if (keys.some(key => seen.has(key))) continue;
        keys.forEach(key => seen.add(key));
        entries.push({ ts, engine: metadata.engine, sessionId: id, model: normalizeModelName(model),
          input: counters[0], output: counters[1], cache: counters[2], total: counters[0] + counters[1] + counters[2] });
      }
    } catch (_) {
      warnings.add("部分本地会话文件无法读取，统计可能不完整。");
    } finally {
      lines.close();
      input.destroy();
    }
  }
  return { entries, coveredSessions };
}

// ── Fallback Scanner (app.db + native session files) ─────────────────────────
async function scanFallback(home, env) {
  const PRICING = {
    "gpt-5.6-luna": { in: 1.25, out: 5.0, cache: 0.3 },
    "gpt-5.6-terra": { in: 2.5, out: 10.0, cache: 0.6 },
    "gpt-6-luna": { in: 1.5, out: 6.0, cache: 0.35 },
    "gpt-6-sol": { in: 2.0, out: 8.0, cache: 0.5 },
    "gpt-6.1-sol": { in: 2.0, out: 8.0, cache: 0.5 },
    "gpt-6.1-terra": { in: 3.0, out: 12.0, cache: 0.75 },
    "gpt-5.4": { in: 2.5, out: 10.0, cache: 0.6 },
    "gemini-3.8-flash": { in: 0.075, out: 0.3, cache: 0.02 },
    "google-antigravity/gemini-3.8-flash": { in: 0.075, out: 0.3, cache: 0.02 },
    "deepseek-v4.1-flash": { in: 0.14, out: 0.28, cache: 0.014 },
    "kimi-k3-2": { in: 0.4, out: 0.8, cache: 0.1 },
    "kimi-k3.1-pro": { in: 0.6, out: 1.2, cache: 0.15 },
    "default": { in: 1.0, out: 3.0, cache: 0.25 }
  };

  function calcCost(model, inp, out, cache) {
    const p = PRICING[model] || PRICING.default;
    return ((inp * p.in) + (out * p.out) + (cache * p.cache)) / 1000000;
  }

  let allEntries = [];
  const knownSessions = new Set();
  const indexedFiles = [];
  const warnings = new Set();
  let sqlite;
  try { sqlite = require("node:sqlite"); } catch (_) { /* Native logs also work on Node 20. */ }
  const appDbPath = path.join(home, ".ccgui-next", "app.db");

  if (sqlite && fs.existsSync(appDbPath)) {
    let db;
    try {
      db = new sqlite.DatabaseSync(appDbPath, { readOnly: true });
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()) {
        indexedFiles.push(...db.prepare("SELECT engine, session_id, file_path FROM sessions WHERE engine IN ('codex', 'claude')").all());
      }
      const tblList = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('usage_ledger', 'usage_ledger_legacy')").all();
      for (const t of tblList) {
        try {
          const rows = db.prepare(`
            SELECT ts, engine, model, session_id, input_tokens, output_tokens, cache_read, cache_write
            FROM ${t.name}
          `).all();
          for (const r of rows) {
            const rowKey = `${r.session_id || ""}_${r.ts}_${r.engine}_${r.model}`;
            if (knownSessions.has(rowKey)) continue;
            knownSessions.add(rowKey);
            const inp = Number(r.input_tokens || 0);
            const out = Number(r.output_tokens || 0);
            const cache = Number(r.cache_read || 0);
            allEntries.push({
              ts: Number(r.ts),
              engine: (r.engine || "other").toLowerCase(),
              sessionId: r.session_id,
              model: normalizeModelName(r.model),
              input: inp,
              output: out,
              cache: cache,
              total: inp + out + cache,
              cost: calcCost(r.model, inp, out, cache)
            });
          }
        } catch (_) { warnings.add("旧版用量记录读取失败，已尝试读取本地会话日志。"); }
      }
    } catch (_) { warnings.add("本地用量数据库读取失败，已尝试读取会话日志。"); }
    finally { if (db) db.close(); }
  }

  const usageStatsDbPath = path.join(home, ".ccgui-next", "usage-stats.db");
  if (sqlite && fs.existsSync(usageStatsDbPath)) {
    let sdb;
    try {
      sdb = new sqlite.DatabaseSync(usageStatsDbPath, { readOnly: true });
      const sTblList = sdb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'events'").all();
      if (sTblList.length > 0) {
        const rows = sdb.prepare(`
          SELECT ts_ms, engine, model, session_id, input, output, cache_read, cache_write
          FROM events
        `).all();
        for (const r of rows) {
          const rowKey = `${r.session_id || ""}_${r.ts_ms}_${r.engine}_${r.model}`;
          if (knownSessions.has(rowKey)) continue;
          knownSessions.add(rowKey);
          const inp = Number(r.input || 0);
          const out = Number(r.output || 0);
          const cache = Number(r.cache_read || 0);
          allEntries.push({
            ts: Number(r.ts_ms),
            engine: (r.engine || "other").toLowerCase(),
            sessionId: r.session_id,
            model: normalizeModelName(r.model),
            input: inp,
            output: out,
            cache: cache,
            total: inp + out + cache,
            cost: calcCost(r.model, inp, out, cache)
          });
        }
      }
    } catch (_) { warnings.add("旧版用量数据库读取失败，已尝试读取本地会话日志。"); }
    finally { if (sdb) sdb.close(); }
  }

  const native = await scanNativeSessions(home, env, indexedFiles, warnings);
  // Native logs are authoritative for sessions they cover; retain legacy-only sessions.
  allEntries = allEntries.filter(entry => !native.coveredSessions.has(sessionKey(entry.engine, entry.sessionId)));
  for (const entry of native.entries) {
    allEntries.push({ ...entry, cost: calcCost(entry.model, entry.input, entry.output, entry.cache) });
  }

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = todayStart - ((now.getDay() + 6) % 7) * 86400000;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  function aggregate(entries, startTs = 0) {
    let filtered = startTs > 0 ? entries.filter(e => e.ts >= startTs) : entries;
    let totalTokens = 0, totalCost = 0, totalInput = 0, totalOutput = 0, totalCache = 0;
    const pMap = {}, mMap = {};

    for (const e of filtered) {
      totalTokens += e.total;
      totalCost += e.cost;
      totalInput += e.input;
      totalOutput += e.output;
      totalCache += e.cache;

      const eng = e.engine.toUpperCase();
      if (!pMap[eng]) pMap[eng] = { name: eng, tokens: 0, cost: 0, models: new Set(), modelsMap: {} };
      pMap[eng].tokens += e.total;
      pMap[eng].cost += e.cost;
      pMap[eng].models.add(e.model);
      if (!pMap[eng].modelsMap[e.model]) pMap[eng].modelsMap[e.model] = { tokens: 0, cost: 0 };
      pMap[eng].modelsMap[e.model].tokens += e.total;
      pMap[eng].modelsMap[e.model].cost += e.cost;

      const m = e.model || "unknown";
      if (!mMap[m]) mMap[m] = { name: m, tokens: 0, cost: 0 };
      mMap[m].tokens += e.total;
      mMap[m].cost += e.cost;
    }

    const allModels = Object.values(mMap).map(m => ({
      name: m.name,
      tokens: m.tokens,
      tokensFormatted: formatTokens(m.tokens),
      cost: m.cost,
      costFormatted: "$" + m.cost.toFixed(2),
      percent: totalTokens > 0 ? Number(((m.tokens / totalTokens) * 100).toFixed(1)) : 0
    })).sort((a, b) => b.tokens - a.tokens);

    const providers = Object.values(pMap).map(p => {
      const pModels = Object.entries(p.modelsMap).map(([mName, mData]) => ({
        name: mName,
        tokens: mData.tokens,
        tokensFormatted: formatTokens(mData.tokens),
        cost: mData.cost,
        costFormatted: "$" + mData.cost.toFixed(2),
        percent: p.tokens > 0 ? Number(((mData.tokens / p.tokens) * 100).toFixed(1)) : 0
      })).sort((a, b) => b.tokens - a.tokens);

      return {
        name: p.name,
        tokens: p.tokens,
        tokensFormatted: formatTokens(p.tokens),
        cost: p.cost,
        costFormatted: "$" + p.cost.toFixed(2),
        percent: totalTokens > 0 ? Number(((p.tokens / totalTokens) * 100).toFixed(2)) : 0,
        modelCount: p.models.size,
        models: pModels
      };
    }).sort((a, b) => b.tokens - a.tokens);

    providers.unshift({
      name: "全部",
      isAll: true,
      tokens: totalTokens,
      tokensFormatted: formatTokens(totalTokens),
      cost: totalCost,
      costFormatted: "$" + totalCost.toFixed(2),
      percent: 100.0,
      modelCount: Object.keys(mMap).length,
      models: allModels
    });

    return {
      totalTokens,
      totalTokensFormatted: formatTokens(totalTokens),
      totalCost: Number(totalCost.toFixed(2)),
      totalCostFormatted: "$" + totalCost.toFixed(2),
      totalInput,
      totalOutput,
      totalCache,
      totalModels: Object.keys(mMap).length,
      cacheHitRate: (totalInput + totalCache) > 0 ? Number(((totalCache / (totalInput + totalCache)) * 100).toFixed(1)) : 0,
      providers,
      allModels
    };
  }

  const heatmap = {};
  for (const e of allEntries) {
    const d = new Date(e.ts);
    const pad = (n) => String(n).padStart(2, "0");
    const dayStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (!heatmap[dayStr]) heatmap[dayStr] = { tokens: 0, cost: 0 };
    heatmap[dayStr].tokens += e.total;
    heatmap[dayStr].cost += e.cost;
  }

  return {
    today: aggregate(allEntries, todayStart),
    week: aggregate(allEntries, weekStart),
    month: aggregate(allEntries, monthStart),
    all: aggregate(allEntries, 0),
    heatmap,
    source: native.entries.length ? "local-native-and-appdb-scan" : "local-appdb-scan",
    warnings: [...warnings],
    fetchedAt: Date.now()
  };
}

async function runScan({ homeDir = os.homedir(), env = process.env } = {}) {
  const ttResult = await scanTokenTrackerBuckets(homeDir);
  if (ttResult) return ttResult;
  return scanFallback(homeDir, env);
}

if (require.main === module) {
  runScan().then((res) => {
    process.stdout.write(JSON.stringify(res));
  }).catch((err) => {
    process.stdout.write(JSON.stringify({ error: err.message }));
  });
} else {
  module.exports = { runScan };
}
