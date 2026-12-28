const USAGE_FRAME = "AI_QUOTA_USAGE:";
const USAGE_CHUNK_BYTES = 36 * 1024;
const MAX_USAGE_BYTES = 16 * 1024 * 1024;
const USAGE_TRANSFER_ID = /^[a-f0-9-]{36}$/;

const USAGE_RUNNER = `
  const fs = require("node:fs");
  const path = require("node:path");
  const homeDir = require("node:os").homedir();
  const [action, arg, extra] = process.argv.slice(1);
  const candidates = [
    ".ccgui-next/plugins/ai-quota-monitor/usage-scanner.cjs",
    ".ccgui-next/plugins/ai-quota-monitor/scripts/usage-scanner.cjs",
    "ccgui-plugins/ai-quota-monitor/scripts/usage-scanner.cjs",
  ];
  const scannerPath = candidates.map(file => path.join(homeDir, file)).find(file => fs.existsSync(file));
  const write = process.stdout.write.bind(process.stdout);
  // 扫描器或其依赖打印的日志不能占用结果的 stdout 额度。
  process.stdout.write = process.stderr.write.bind(process.stderr);
  async function run() {
    if (!scannerPath) return { error: "未找到本地用量扫描器" };
    const { runScan, usageTransfer } = require(scannerPath);
    if (!usageTransfer) return { error: "用量扫描器版本不匹配，请重新安装插件" };
    switch (action) {
      case "scan":
      case "supplements":
        return usageTransfer.start(homeDir, await runScan({
          forcePricing: arg === "true", supplementsOnly: action === "supplements"
        }), extra === "gzip");
      case "read": return usageTransfer.read(homeDir, arg, Number(extra));
      case "remove": await usageTransfer.remove(homeDir, arg); return { ok: true };
      default: throw new Error("Unsupported usage action");
    }
  }
  const send = value => write("${USAGE_FRAME}" + JSON.stringify(value) + "\\n");
  run().then(send, () => send({ error: "本地用量扫描或读取失败" }));
`;

async function usageRequest(invoke, action, arg, extra = "") {
  const result = await invoke("plugin_exec_run", {
    bin: "node",
    args: ["--no-warnings", "-e", USAGE_RUNNER, "--", action, arg, extra],
    timeoutMs: 30000,
  });
  if (result?.code !== 0) throw new Error("无法运行本地用量扫描器");
  const output = result.stdout?.trim();
  if (!output?.startsWith(USAGE_FRAME)) throw new Error("用量响应缺失");
  let response;
  try {
    response = JSON.parse(output.slice(USAGE_FRAME.length));
  } catch {
    throw new Error("用量响应不完整");
  }
  if (response?.error) throw new Error(response.error);
  if (!response || typeof response !== "object") throw new Error("用量响应格式无效");
  return response;
}

function decodeUsageChunk(chunk, size, offset) {
  const expected = Math.min(USAGE_CHUNK_BYTES, size - offset);
  if (typeof chunk !== "string" || chunk.length !== 4 * Math.ceil(expected / 3)) {
    throw new Error("用量响应分段长度不匹配");
  }
  const decoded = Uint8Array.from(atob(chunk), character => character.charCodeAt(0));
  if (decoded.byteLength !== expected) throw new Error("用量响应分段长度不匹配");
  return decoded;
}

function ensureUsageActive(isActive) {
  if (!isActive()) throw new Error("用量刷新已取消");
}

export async function readLocalUsage(invoke, { forcePricing = false, supplementsOnly = false, isActive = () => true } = {}) {
  const encoding = typeof DecompressionStream === "function" ? "gzip" : "utf8";
  const first = await usageRequest(invoke, supplementsOnly ? "supplements" : "scan", String(forcePricing), encoding);
  const id = typeof first.id === "string" && USAGE_TRANSFER_ID.test(first.id) ? first.id : null;
  try {
    ensureUsageActive(isActive);
    const { size } = first;
    if (first.encoding !== encoding || !Number.isSafeInteger(size) || size <= 0 ||
        size > MAX_USAGE_BYTES || Boolean(id) !== (size > USAGE_CHUNK_BYTES)) {
      throw new Error("用量响应格式无效");
    }
    const chunks = [decodeUsageChunk(first.chunk, size, 0)];
    for (let offset = USAGE_CHUNK_BYTES; offset < size; offset += USAGE_CHUNK_BYTES) {
      ensureUsageActive(isActive);
      const next = await usageRequest(invoke, "read", id, String(offset));
      if (next.offset !== offset) throw new Error("用量响应分段顺序错误");
      chunks.push(decodeUsageChunk(next.chunk, size, offset));
    }
    ensureUsageActive(isActive);
    const stream = new Blob(chunks).stream();
    const payload = encoding === "gzip" ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
    const stats = await new Response(payload).json();
    if (supplementsOnly) {
      if (!Array.isArray(stats?.entries)) throw new Error("补充用量格式无效");
      return stats;
    }
    if (!["today", "week", "month", "all"].every(key => Number.isFinite(stats?.[key]?.totalTokens)) ||
        !stats.heatmap || typeof stats.heatmap !== "object" || Array.isArray(stats.heatmap)) {
      throw new Error("用量统计结果格式无效");
    }
    return stats;
  } finally {
    if (id) {
      try {
        await usageRequest(invoke, "remove", id);
      } catch {
        // 卸载可能撤销桥接权限。遗留文件将在下次大结果传输时清理。
        if (isActive()) console.warn("[ai-quota-monitor] 本地用量临时文件清理失败");
      }
    }
  }
}
