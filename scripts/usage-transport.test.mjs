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
    exports.runScan = ({ forcePricing }) => {
      if (!forcePricing) throw Error("manual refresh must force pricing");
      process.stdout.write('scanner log mentioning {json}\\n');
      return require(${JSON.stringify(resultPath)});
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
