import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { runScan } = require("./usage-scanner.cjs");
let DatabaseSync;
try { ({ DatabaseSync } = require("node:sqlite")); } catch (_) {}

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-usage-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, env: {}, fetchPrices: async () => { throw new Error("offline fixture"); } };
}
function write(homeDir, relative, contents) {
  const file = path.join(homeDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
function jsonl(homeDir, relative, records) {
  return write(homeDir, relative, records.map(r => JSON.stringify(r)).join("\n") + "\n");
}
const now = new Date();
const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString();
const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString();
const usage = (input, output, cache = 0) => ({ input_tokens: input, output_tokens: output,
  cached_input_tokens: cache, total_tokens: input + output, reasoning_output_tokens: output });
const meta = id => ({ type: "session_meta", payload: { id } });
const context = model => ({ type: "turn_context", payload: { model } });
const count = (total, timestamp = today, last = total) => ({ type: "event_msg", timestamp,
  payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } } });
const record = (id, value, total = value, timestamp = today) => ({ type: "token_usage_record", timestamp,
  payload: { response_id: id, usage: value, thread_token_usage: total } });

test("没有 TokenTracker 和用量表时，直接统计 Codex 新日志、日/总计及热力图", async t => {
  const options = fixture(t);
  const records = [meta("native"), context("provider/gpt-6-sol"),
    record("r1", usage(100, 10, 60), usage(100, 10, 60), yesterday),
    count(usage(100, 10, 60), yesterday),
    record("r2", usage(200, 20, 150), usage(300, 30, 210)),
    count(usage(300, 30, 210)), count(usage(300, 30, 210)),
    { type: "event_msg", payload: { type: "token_count", info: null } }];
  const file = jsonl(options.homeDir, ".codex/sessions/2026/11/session.jsonl", records);
  fs.appendFileSync(file, '{"type":'); // In-flight final line must not discard historical usage.
  const result = await runScan(options);
  assert.equal(result.today.totalTokens, 220);
  assert.equal(result.all.totalTokens, 330);
  assert.equal(result.all.totalInput, 90);
  assert.equal(result.all.totalOutput, 30);
  assert.equal(result.all.totalCache, 210);
  assert.equal(result.all.cacheHitRate, 70);
  assert.equal(result.all.allModels[0].name, "gpt-6-sol");
  assert.deepEqual(Object.values(result.heatmap).map(d => d.tokens).sort((a,b) => a-b), [110, 220]);
  assert.deepEqual(result.warnings, []);
});

test("旧版累计计数按增量统计，兼容计数重置及同一文件升级到新格式", async t => {
  const options = fixture(t);
  jsonl(options.homeDir, ".codex/sessions/old.jsonl", [meta("old"), context("old-model"),
    count(usage(100, 10, 60)), count(usage(100, 10, 60)),
    count(usage(160, 20, 80)), context("new-model"),
    record("upgrade", usage(40, 10, 20), usage(200, 30, 100)),
    count(usage(200, 30, 100)), count(usage(20, 5, 10))]);
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 255);
  assert.deepEqual(result.all.allModels.map(m => [m.name, m.tokens]), [["old-model", 180], ["new-model", 75]]);
});

test("自定义 Codex 目录和归档副本去重，不依赖 SQLite 模块", async t => {
  const options = fixture(t);
  const custom = "custom codex";
  options.env.CODEX_HOME = path.join(options.homeDir, custom);
  const records = [meta("duplicate"), context("gpt-6-sol"), record("unique", usage(70, 7, 40)), count(usage(70, 7, 40))];
  jsonl(options.homeDir, custom + "/sessions/a.jsonl", records);
  jsonl(options.homeDir, custom + "/archived_sessions/copy.jsonl", records);
  write(options.homeDir, ".ccgui-next/app.db", "SQLite is unavailable in this test");
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(fileURLToPath(new URL("./usage-scanner.cjs", import.meta.url)), "utf8"), {
    module, process, require(name) {
      if (name === "node:sqlite") throw new Error("No such built-in module: node:sqlite");
      return require(name);
    }
  });
  const result = await module.exports.runScan(options);
  assert.equal(result.all.totalTokens, 77);
});

test("Claude 日志计算读写缓存并去除重复消息块，支持自定义目录", async t => {
  const options = fixture(t);
  options.env.CLAUDE_CONFIG_DIR = path.join(options.homeDir, "custom claude");
  const assistant = { type: "assistant", timestamp: today, sessionId: "claude-session", requestId: "request-1",
    message: { id: "message-1", role: "assistant", model: "claude-test", usage: {
      input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30, cache_creation_input_tokens: 20 } } };
  jsonl(options.homeDir, "custom claude/projects/work/session.jsonl", [assistant, assistant,
    { type: "user", timestamp: today, message: { role: "user", content: "not usage" } }]);
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 65);
  assert.equal(result.all.totalInput, 30);
  assert.equal(result.all.providers[1].name, "CLAUDE");
});

test("新版 app.db 只有会话索引时，读取索引指向的自定义日志路径", { skip: !DatabaseSync }, async t => {
  const options = fixture(t);
  const file = jsonl(options.homeDir, "external/session.jsonl", [meta("indexed"), context("model"), count(usage(40, 4))]);
  const dbFile = write(options.homeDir, ".ccgui-next/app.db", "");
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("CREATE TABLE sessions(engine TEXT, session_id TEXT, file_path TEXT)");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run("codex", "indexed", file);
  } finally { db.close(); }
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 44);
  assert.deepEqual(result.warnings, []);
});

test("旧表与原生日志同会话不重复累计，保留只有旧表记录的会话", { skip: !DatabaseSync }, async t => {
  const options = fixture(t);
  jsonl(options.homeDir, ".codex/sessions/native.jsonl", [meta("native"), context("gpt-6-sol"), count(usage(100, 10, 60))]);
  const db = new DatabaseSync(write(options.homeDir, ".ccgui-next/app.db", ""));
  try {
    db.exec("CREATE TABLE usage_ledger(ts INTEGER, engine TEXT, model TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER)");
    const insert = db.prepare("INSERT INTO usage_ledger VALUES(?,?,?,?,?,?,?,?)");
    insert.run(Date.parse(today), "codex", "gpt-6-sol", "native", 40, 10, 60, 0);
    insert.run(Date.parse(today), "omp", "other-model", "legacy", 10, 5, 20, 0);
  } finally { db.close(); }
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 145);
  assert.deepEqual(result.all.providers.slice(1).map(p => [p.name, p.tokens]), [["CODEX", 110], ["OMP", 35]]);
});

test("损坏数据库不影响原生日志扫描，并返回读取异常提示", { skip: !DatabaseSync }, async t => {
  const options = fixture(t);
  write(options.homeDir, ".ccgui-next/app.db", "not a database");
  jsonl(options.homeDir, ".codex/sessions/native.jsonl", [meta("native"), context("model"), count(usage(50, 5))]);
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 55);
  assert.ok(result.warnings.length);
});

test("TokenTracker 已有统计仍优先使用，空统计回退到原生日志", async t => {
  const options = fixture(t);
  jsonl(options.homeDir, ".codex/sessions/native.jsonl", [meta("native"), context("model"), count(usage(50, 5))]);
  const corePath = ".tokentracker/tracker/cursor-store-v2/generations/gen-1/core-v3.json";
  write(options.homeDir, corePath, JSON.stringify({ hourly: { buckets: { ["codex|model|" + today]: {
    totals: usage(200, 20, 100) } } } }));
  const result = await runScan(options);
  assert.equal(result.all.totalTokens, 220);
  assert.equal(result.source, "tokentracker-plus-live");
  write(options.homeDir, corePath, JSON.stringify({ hourly: { buckets: {} } }));
  assert.equal((await runScan(options)).all.totalTokens, 55);
});

test("没有任何本地记录时返回正常空统计", async t => {
  const result = await runScan(fixture(t));
  assert.equal(result.all.totalTokens, 0);
  assert.deepEqual(result.heatmap, {});
  assert.deepEqual(result.warnings, []);
});

test('原生日志和 TokenTracker 使用同一同步价格，刷新后重新计算所有汇总', async t => {
  const options = fixture(t);
  const u = { ...usage(100,10,60), cache_write_input_tokens:20 };
  jsonl(options.homeDir,'.codex/sessions/prices.jsonl',[meta('prices'),context('gpt-6-astra'),record('price-r',u),count(u)]);
  const native = await runScan(options);
  const expected = (20*10+20*12.5+10*50+60)/1e6;
  assert.ok(Math.abs(native.all.totalCost-expected)<1e-12);
  assert.equal(native.all.totalCacheWrite,20);
  assert.equal(native.all.totalTokens,110);
  const file = '.tokentracker/tracker/cursor-store-v2/generations/gen-1/core.json';
  write(options.homeDir,file,JSON.stringify({hourly:{buckets:{['codex|gpt-6-astra|'+today]:{
    totals:{input_tokens:20,output_tokens:10,cached_input_tokens:60,cache_creation_input_tokens:20,total_tokens:110}
  }}}}));
  const tracker = await runScan(options);
  assert.equal(tracker.all.totalCost,native.all.totalCost);
  const fetchPrices = async () => ({openai:{models:{'gpt-6-astra':{cost:{input:20,output:100,cache_read:2,cache_write:25}}}},
    anthropic:{models:{'claude-opus-5-5':{cost:{input:4,output:20,cache_read:.2,cache_write:5}}}}});
  const synced = await runScan({...options,forcePricing:true,fetchPrices});
  assert.equal(synced.all.totalCost,native.all.totalCost*2);
  assert.equal(synced.today.totalCost,synced.all.totalCost);
  assert.equal(Object.values(synced.heatmap)[0].cost,synced.all.totalCost);
});

test('Claude 5m / 1h 写缓存费率、未知模型及热力图不会误显示免费', async t => {
  const options = fixture(t);
  const assistant = (id,model) => ({timestamp:today,sessionId:'claude',message:{id,role:'assistant',model,
    usage:{input_tokens:100,output_tokens:10,cache_read_input_tokens:500,cache_creation_input_tokens:400,
      cache_creation:{ephemeral_5m_input_tokens:300,ephemeral_1h_input_tokens:100}}}});
  jsonl(options.homeDir,'.claude/projects/test/session.jsonl',[assistant('a','claude-opus-5-5'),assistant('b','unknown')]);
  const result = await runScan(options);
  assert.ok(Math.abs(result.all.totalCost-(100*4+10*20+500*.2+300*5+100*8)/1e6)<1e-12);
  assert.equal(result.all.unpricedTokens,1010);
  assert.match(result.all.totalCostFormatted,/^≥\$/);
  assert.equal(result.all.allModels.find(m=>m.name==='unknown').costFormatted,'未定价');
  assert.match(Object.values(result.heatmap)[0].costFormatted,/^≥\$/);
  assert.deepEqual(result.pricing.unpricedModels,['unknown']);
});

test('TokenTracker 已记录的快速/长上下文交集正确收费，不重复增加 Token', async t => {
  const options = fixture(t);
  const tks={ input_tokens:1000, output_tokens:100, cached_input_tokens:500, cache_creation_input_tokens:200,
    reasoning_output_tokens:50, total_tokens:1800,
    long_context_input_tokens:400, long_context_output_tokens:40, long_context_cached_input_tokens:200, long_context_cache_creation_input_tokens:80,
    priority_input_tokens:300,priority_output_tokens:30,priority_cached_input_tokens:150,priority_cache_creation_input_tokens:60,
    priority_long_context_input_tokens:100,priority_long_context_output_tokens:10,priority_long_context_cached_input_tokens:50,priority_long_context_cache_creation_input_tokens:20,
    ultrafast_input_tokens:100,ultrafast_output_tokens:10,ultrafast_cached_input_tokens:50,ultrafast_cache_creation_input_tokens:20,
    ultrafast_long_context_input_tokens:100,ultrafast_long_context_output_tokens:10,ultrafast_long_context_cached_input_tokens:50,ultrafast_long_context_cache_creation_input_tokens:20 };
  write(options.homeDir,'.tokentracker/tracker/cursor-store-v2/generations/gen-1/core.json',JSON.stringify({hourly:{buckets:{['codex|gpt-6-astra|'+today]:{totals:tks}}}}));
  const result=await runScan(options);
  const base=(1000*10+100*50+500+200*12.5)/1e6;
  const longPremium=(400*10+40*25+200+80*12.5)/1e6;
  const fastPremium=(300*10+30*50+150+60*12.5+100*10+10*25+50+20*12.5)/1e6;
  const ultraPremium=5*(100*20+10*75+50*2+20*25)/1e6;
  assert.ok(Math.abs(result.all.totalCost-base-longPremium-fastPremium-ultraPremium)<1e-12);
  assert.equal(result.all.totalTokens,1800);assert.equal(result.all.totalInput,1200);assert.equal(result.all.totalOutput,100);
});

test("宿主模式只补充额外工具的已落盘用量，不执行 TokenTracker 同步脚本", async t => {
  const options = fixture(t);
  const marker = path.join(options.homeDir, "sync-started");
  write(options.homeDir, ".tokentracker/tracker/app/src/commands/sync.js",
    'exports.cmdSync = () => require("fs").writeFileSync(' + JSON.stringify(marker) + ', "1")');
  const buckets = Object.fromEntries(["codex","claude","omp","pi","workbuddy"].map(engine =>
    [engine + "|test|" + today, { totals: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } }]));
  write(options.homeDir, ".tokentracker/tracker/cursor-store-v2/generations/gen-1/core.json",
    JSON.stringify({ hourly: { buckets } }));
  const data = await runScan({ ...options, supplementsOnly: true });
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(data.entries.map(e => [e.engine,e.total]), [["workbuddy",110]]);
});

test("跨天缓存不能作为今日数据，未来日期不进入各周期和热力图", async t => {
  const options = fixture(t);
  const tomorrow = new Date(now.getFullYear(),now.getMonth(),now.getDate()+1,1).toISOString();
  jsonl(options.homeDir, ".codex/sessions/future.jsonl", [meta("clock"),context("m"),
    record("a",usage(100,10)),record("b",usage(500,50),usage(600,60),tomorrow)]);
  const result = await runScan(options);
  assert.equal(result.today.totalTokens,110);
  assert.equal(result.all.totalTokens,110);
  assert.equal(Object.keys(result.heatmap).length,1);
  const { isCurrentUsage } = require("./usage-summary.cjs");
  assert.ok(isCurrentUsage(result));
  assert.equal(isCurrentUsage({ ...result, fetchedAt: Date.parse(yesterday) }),false);
  assert.equal(isCurrentUsage({ ...result, asOfDay: "2000-01-01", fetchedAt: Date.now() }),false);
  assert.equal(isCurrentUsage({}),false);
});
