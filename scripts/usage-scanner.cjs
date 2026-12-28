/**
 * Local AI Token Usage Scanner & Aggregator
 * Uses TokenTracker when installed, otherwise reads legacy ledgers and native
 * Codex / Claude session logs without requiring SQLite or TokenTracker.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");
const usageSummary = require("./usage-summary.cjs");
const { normalizeModelName, summarizeUsage } = usageSummary;
const { loadPricing, estimateCost } = require("./usage-pricing.cjs");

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

const HOST_ENGINES = new Set(["codex", "claude", "pi", "omp"]);

async function scanTokenTrackerBuckets(home, supplementsOnly = false) {
  const ttBase = path.join(home, ".tokentracker", "tracker", "cursor-store-v2", "generations");
  const syncFile = path.join(home, ".tokentracker", "tracker", "app", "src", "commands", "sync.js");
  if (!fs.existsSync(ttBase) && !fs.existsSync(syncFile)) return null;

  // 宿主已负责增量扫描，其他工具只读 TokenTracker 已落盘的统计。
  if (!supplementsOnly) await syncTokenTracker(home);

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

    const entries = [];
    for (const [key, bucket] of Object.entries(buckets)) {
      const [engine, model, timestamp] = key.split("|");
      if (supplementsOnly && HOST_ENGINES.has(engine.toLowerCase())) continue;
      const t = bucket.totals || {};
      const ts = Date.parse(timestamp);
      if (!Number.isFinite(ts)) continue;
      // TokenTracker excludes both cache reads and writes from input_tokens.
      const parts = trackerPricingParts(t, engine);
      const cacheWrite = tokenNumber(t.cache_creation_input_tokens ?? t.cache_write_input_tokens);
      const input = tokenNumber(t.input_tokens) + cacheWrite;
      const output = trackerOutput(t, engine);
      const cache = tokenNumber(t.cached_input_tokens);
      entries.push({ ts, engine: engine || "other", model: normalizeModelName(model), pricingModel: model,
        input, output, cache, cacheWrite, aggregated: true, pricingParts: parts,
        total: tokenNumber(t.total_tokens) || input + output + cache });
    }
    return entries.length ? { entries, source: "tokentracker-plus-live", warnings: [] } : null;
  } catch (err) {
    if (supplementsOnly) throw new Error("无法读取 TokenTracker 用量");
    return null;
  }
}

function tokenNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function trackerOutput(row, engine, prefix = "") {
  const folded = ["codex", "acode", "every-code", "omo", "cline", "muse"].includes(engine);
  return tokenNumber(row[prefix + "output_tokens"]) + (folded ? 0 : tokenNumber(row[prefix + "reasoning_output_tokens"]));
}

// These columns describe overlapping subsets, not additional token volume.
// Split them into disjoint standard/fast/ultrafast and short/long groups.
function trackerPricingParts(row, engine) {
  const vector = prefix => [tokenNumber(row[prefix + "input_tokens"]), trackerOutput(row, engine, prefix),
    tokenNumber(row[prefix + "cached_input_tokens"]),
    tokenNumber(row[prefix + "cache_creation_input_tokens"] ?? row[prefix + "cache_write_input_tokens"])];
  const total = vector(""), long = vector("long_context_");
  const fast = vector("priority_"), fastLong = vector("priority_long_context_");
  const ultra = vector("ultrafast_"), ultraLong = vector("ultrafast_long_context_");
  const minus = (a, b) => a.map((n,i) => n - b[i]);
  const standardLong = minus(minus(long, fastLong), ultraLong);
  const fastShort = minus(fast, fastLong), ultraShort = minus(ultra, ultraLong);
  const standardShort = minus(minus(minus(total, long), fastShort), ultraShort);
  const groups = [[standardShort, undefined, false], [standardLong, undefined, true],
    [fastShort, "fast", false], [fastLong, "fast", true], [ultraShort, "ultrafast", false], [ultraLong, "ultrafast", true]];
  if (groups.some(([v]) => v.some(n => n < 0))) return null;
  return groups.filter(([v]) => v.some(n => n > 0)).map(([v, serviceTier, isLong]) => ({
    input: v[0] + v[3], output: v[1], cache: v[2], cacheWrite: v[3], serviceTier,
    aggregated: true, contextTokens: isLong ? 272001 : undefined,
  }));
}

function codexCounters(usage) {
  return ["input_tokens", "output_tokens", "cached_input_tokens", "cache_write_input_tokens"].map(k => tokenNumber(usage?.[k]));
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
    let previous = [0, 0, 0, 0];
    let serviceTier;
    const input = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch (_) { continue; } // Includes an unfinished live tail.
        if (!record || typeof record !== "object") continue;
        const payload = record.payload || {};
        let usage, keys, counters, cacheWriteLong = 0, requestTier, inferenceGeo;
        if (metadata.engine === "codex") {
          if (record.type === "session_meta") { id = payload.id || id; continue; }
          if (record.type === "turn_context") {
            model = payload.model || model;
            serviceTier = payload.service_tier;
            continue;
          }
          if (record.type === "token_usage_record" && payload.usage) {
            usage = payload.usage;
            model = payload.model || model;
            requestTier = payload.service_tier || usage.service_tier;
            cacheWriteLong = tokenNumber(usage.cache_creation?.ephemeral_12h_input_tokens);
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
          counters = [Math.max(0, counters[0] - counters[2]), counters[1], counters[2], counters[3]];
        } else {
          const message = record.message;
          if (message?.role !== "assistant" || !message.usage) continue;
          id = record.sessionId || id;
          model = message.model || "unknown";
          usage = message.usage;
          counters = [tokenNumber(usage.input_tokens) + tokenNumber(usage.cache_creation_input_tokens),
            tokenNumber(usage.output_tokens), tokenNumber(usage.cache_read_input_tokens),
            tokenNumber(usage.cache_creation_input_tokens)];
          cacheWriteLong = tokenNumber(usage.cache_creation?.ephemeral_1h_input_tokens);
          requestTier = usage.speed || message.speed || record.speed || usage.service_tier;
          inferenceGeo = usage.inference_geo;
          // Claude may store the same assistant usage on multiple content blocks.
          keys = ["claude:" + JSON.stringify([id, message.id || record.uuid || record.timestamp, record.requestId])];
        }
        const ts = typeof record.timestamp === "number" ? record.timestamp : Date.parse(record.timestamp);
        if (!Number.isFinite(ts) || !counters || counters[0] + counters[1] + counters[2] <= 0) continue;
        coveredSessions.add(sessionKey(metadata.engine, id));
        if (keys.some(key => seen.has(key))) continue;
        keys.forEach(key => seen.add(key));
        entries.push({ ts, engine: metadata.engine, sessionId: id, model: normalizeModelName(model), pricingModel: model,
          cacheWrite: counters[3], cacheWriteLong, serviceTier: requestTier || serviceTier, inferenceGeo,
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
              model: normalizeModelName(r.model), pricingModel: r.model,
              input: inp,
              output: out,
              cache: cache,
              total: inp + out + cache,
              cacheWrite: tokenNumber(r.cache_write)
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
            model: normalizeModelName(r.model), pricingModel: r.model,
            input: inp,
            output: out,
            cache: cache,
            total: inp + out + cache,
            cacheWrite: tokenNumber(r.cache_write)
          });
        }
      }
    } catch (_) { warnings.add("旧版用量数据库读取失败，已尝试读取本地会话日志。"); }
    finally { if (sdb) sdb.close(); }
  }

  const native = await scanNativeSessions(home, env, indexedFiles, warnings);
  // Native logs are authoritative for sessions they cover; retain legacy-only sessions.
  allEntries = allEntries.filter(entry => !native.coveredSessions.has(sessionKey(entry.engine, entry.sessionId)));
  allEntries.push(...native.entries);
  return { entries: allEntries, source: native.entries.length ? "local-native-and-appdb-scan" : "local-appdb-scan", warnings: [...warnings] };
}

function priceUsage(scan, pricing) {
  const allEntries = scan.entries.map(e => {
    const parts = e.pricingParts === undefined ? [e] : e.pricingParts;
    const costs = parts?.map(part => estimateCost(pricing, { ...part, model: e.pricingModel || e.model }));
    const cost = !costs?.length || costs.some(value => value === null) ? null : costs.reduce((a,b) => a+b, 0);
    return { ...e, cost };
  });
  return { ...scan, entries: allEntries, pricing: pricing.info };
}

async function runScan({ homeDir = os.homedir(), env = process.env, forcePricing = false, fetchPrices, nowMs, supplementsOnly = false } = {}) {
  if (supplementsOnly) {
    const scan = await scanTokenTrackerBuckets(homeDir, true);
    if (!scan) return { entries: [] };
    const pricing = await loadPricing({ homeDir, forcePricing, fetchPrices, nowMs });
    const priced = priceUsage(scan, pricing);
    // 跨进程只传汇总字段，不传价格拆分、项目路径或会话标识。
    const entries = priced.entries.map(({ ts, engine, model, input, output, cache, cacheWrite, total, cost }) =>
      ({ ts, engine, model, input, output, cache, cacheWrite, total, cost }));
    return { entries, pricing: priced.pricing };
  }
  const [pricing, scan] = await Promise.all([
    loadPricing({ homeDir, forcePricing, fetchPrices, nowMs }),
    (async () => await scanTokenTrackerBuckets(homeDir) || await scanFallback(homeDir, env))(),
  ]);
  return summarizeUsage(priceUsage(scan, pricing));
}

if (require.main === module) {
  runScan().then((res) => {
    process.stdout.write(JSON.stringify(res));
  }).catch((err) => {
    process.stdout.write(JSON.stringify({ error: err.message }));
  });
} else {
  module.exports = { runScan, usageTransfer: require("./usage-transfer.cjs") };
}
