import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readLocalUsage } from "../src/usage-transport.js";
import summary from "./usage-summary.cjs";

const { readHostUsage, summarizeUsage } = summary;

const execFileAsync = promisify(execFile);
const hostOutputLimit = 64 * 1024;
const transferModule = fileURLToPath(new URL("./usage-transfer.cjs", import.meta.url));

async function createFixture(t, stats) {
  const homeDir = await mkdtemp(join(tmpdir(), "quota-transport-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const scannerPath = join(homeDir, ".ccgui-next/plugins/ai-quota-monitor/usage-scanner.cjs");
  const resultPath = join(homeDir, "fixture.json");
  await mkdir(dirname(scannerPath), { recursive: true });
  await writeFile(resultPath, JSON.stringify(stats));
  await writeFile(scannerPath, `
    exports.usageTransfer = require(${JSON.stringify(transferModule)});
    exports.runScan = ({ forcePricing, supplementsOnly }) => {
      const result = require(${JSON.stringify(resultPath)});
      if (result.entries && !supplementsOnly) throw Error("expected supplements");
      if (!forcePricing) throw Error("manual refresh must force pricing");
      process.stdout.write('scanner log mentioning {json}\\n');
      return result;
    };
  `);
  const calls = [];
  async function invoke(command, { bin, args }) {
    assert.equal(command, "plugin_exec_run");
    assert.equal(bin, "node");
    const { stdout } = await execFileAsync(process.execPath, args, {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      encoding: "buffer",
    });
    calls.push({ action: args[4], bytes: stdout.length });
    return { code: 0, stdout: stdout.subarray(0, hostOutputLimit).toString("utf8") };
  }
  const transferDir = join(homeDir, ".ccgui-next/plugin-data/ai-quota-monitor/usage-transfer");
  return { invoke, calls, transferDir };
}

function usageFixture(models) {
  const range = { totalTokens: 228_285_907, allModels: models };
  return { today: range, week: range, month: range, all: range,
    heatmap: { "2026-12-07": { tokens: range.totalTokens } } };
}

test("超过宿主 64 KiB 的用量 JSON 可通过一次压缩响应完整返回", async t => {
  const stats = usageFixture(Array.from({ length: 400 }, (_, i) => ({
    name: `模型-${i}-带有中文和 emoji 🧪`, tokens: i,
  })));
  assert.ok(Buffer.byteLength(JSON.stringify(stats)) > hostOutputLimit);
  const { invoke, calls } = await createFixture(t, stats);
  assert.deepEqual(await readLocalUsage(invoke, { forcePricing: true }), stats);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].bytes < hostOutputLimit);
});

test("超大压缩结果自动分段，完整读回后移除临时文件", async t => {
  const stats = usageFixture(Array.from({ length: 600 }, () => ({
    name: randomBytes(100).toString("hex"), tokens: 123,
  })));
  const { invoke, calls, transferDir } = await createFixture(t, stats);
  assert.deepEqual(await readLocalUsage(invoke, { forcePricing: true }), stats);
  assert.ok(calls.filter(call => call.action === "read").length >= 2);
  assert.ok(calls.every(call => call.bytes < hostOutputLimit));
  assert.deepEqual(await readdir(transferDir), []);
});

test("分段响应损坏时拒绝部分数据并清理临时文件", async t => {
  const stats = usageFixture(Array.from({ length: 400 }, () => ({ name: randomBytes(100).toString("hex") })));
  const { invoke, transferDir } = await createFixture(t, stats);
  const damaged = async (command, args) => {
    const result = await invoke(command, args);
    return args.args[4] === "read" ? { ...result, stdout: result.stdout.slice(0, -8) } : result;
  };
  await assert.rejects(readLocalUsage(damaged, { forcePricing: true }), /用量响应/);
  assert.deepEqual(await readdir(transferDir), []);
});

test("取消大型刷新后不读取剩余分段，并清理临时文件", async t => {
  const stats = usageFixture(Array.from({ length: 400 }, () => ({ name: randomBytes(100).toString("hex") })));
  const { invoke, calls, transferDir } = await createFixture(t, stats);
  await assert.rejects(readLocalUsage(invoke, { forcePricing: true, isActive: () => false }), /刷新已取消/);
  assert.deepEqual(calls.map(call => call.action), ["scan", "remove"]);
  assert.deepEqual(await readdir(transferDir), []);
});

test("没有解压 API 时分段传输原始 UTF-8 数据", async t => {
  const original = globalThis.DecompressionStream;
  globalThis.DecompressionStream = undefined;
  t.after(() => { globalThis.DecompressionStream = original; });
  const stats = usageFixture(Array.from({ length: 400 }, (_, i) => ({ name: `模型-${i}🧪`, tokens: i })));
  const { invoke, calls, transferDir } = await createFixture(t, stats);
  assert.deepEqual(await readLocalUsage(invoke, { forcePricing: true }), stats);
  assert.ok(calls.some(call => call.action === "read"));
  assert.deepEqual(await readdir(transferDir), []);
});

test("按宿主本地日查询，沿用宿主费用，缓存读写各计一次，推理不另加", async () => {
  // 周六和次周周一在同一个月内，月汇总包含两天，周汇总只包含周一。
  const saturday = "2025-02-08";
  const monday = "2025-02-10";
  const calls = [];
  const api = {
    async refresh() { calls.push("refresh"); },
    async query(q) {
      calls.push(q);
      return { firstDay: saturday, rows: [
        { bucket: saturday, engine: "codex", model: "gpt", input: 40_000_000, output: 0,
          cacheRead: 0, cacheWrite: 0, cost: 48 },
        { bucket: monday, engine: "codex", model: "gpt", input: 200_000, output: 50_000,
          cacheRead: 12_750_000, cacheWrite: 0, reasoning: 10_000, cost: 8.25, project: "private-path" },
      ].filter(row => row.bucket >= q.from && row.bucket <= q.to) };
    },
  };
  const now = new Date(2025, 1, 10, 10);
  const extra = { entries: [
    { ts: now.getTime(), engine: "CODEX", model: "gpt", input: 5000, output: 0, cache: 0, total: 5000, cost: 1 },
    { ts: new Date(2025, 1, 8, 12).getTime(), engine: "workbuddy", model: "kimi",
      input: 2_000_000, output: 0, cache: 0, total: 2_000_000, cost: null },
  ] };
  const scan = await readHostUsage(api, async () => extra, now);
  const result = summarizeUsage(scan, now);
  assert.deepEqual(calls, ["refresh", { from: monday, to: monday, bucket: "day" },
    { from: saturday, to: monday, bucket: "day" }]);
  assert.equal(result.today.totalTokens, 13_000_000);
  assert.equal(result.today.totalCostFormatted, "$8.25");
  assert.equal(result.week.totalTokens, 13_000_000);
  assert.equal(result.month.totalTokens, 55_000_000);
  assert.equal(result.heatmap[saturday].tokens, 42_000_000);
  assert.equal(result.today.providers.length, 2);
  assert.doesNotMatch(JSON.stringify(scan), /private-path/);
});

test("补充源失败仍显示宿主用量并警告，宿主查询失败不伪造零用量", async () => {
  const api = { refresh:async()=>{}, query: async ({to}) => ({rows:[
    {bucket:to,engine:"claude",model:"opus",input:10,output:5,cacheRead:30,cacheWrite:20,cost:null}
  ]}) };
  const fail = async () => { throw Error("offline"); };
  const scan = await readHostUsage(api, fail);
  assert.equal(scan.entries[0].total,65);
  assert.equal(scan.entries[0].cacheWrite,20);
  assert.equal(scan.entries[0].cost,null);
  assert.match(scan.warnings.join(" "),/TokenTracker/);
  await assert.rejects(readHostUsage({...api,query:fail},fail), /offline/);
});

test("补充模式经 Node 桥传回额外工具，不把旧扫描器的全量汇总当成补充数据", async t => {
  const stats = { entries: [{ engine: "workbuddy", total: 32 }] };
  const { invoke, calls } = await createFixture(t, stats);
  assert.deepEqual(await readLocalUsage(invoke, { forcePricing: true, supplementsOnly: true }), stats);
  assert.deepEqual(calls.map(c => c.action), ["supplements"]);
  const legacy = await createFixture(t, usageFixture([]));
  await assert.rejects(readLocalUsage(legacy.invoke, { forcePricing: true, supplementsOnly: true }), /补充用量格式无效/);
});

test("卸载后不再发起宿主查询或补充扫描", async () => {
  let active = true;
  const api = { async refresh() { active = false; }, query: assert.fail };
  await assert.rejects(readHostUsage(api, assert.fail, new Date(), () => active), /已取消/);
});
