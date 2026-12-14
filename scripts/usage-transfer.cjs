const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

// 36 KiB 编码成 48 KiB Base64，为宿主的 64 KiB stdout 上限预留空间。
const CHUNK_BYTES = 36 * 1024;
const MAX_USAGE_BYTES = 16 * 1024 * 1024;
const TRANSFER_TTL_MS = 60 * 60 * 1000;
const TRANSFER_ID = /^[a-f0-9-]{36}$/;

function transferDirectory(homeDir) {
  return path.join(homeDir, ".ccgui-next", "plugin-data", "ai-quota-monitor", "usage-transfer");
}

function transferFile(homeDir, id) {
  if (!TRANSFER_ID.test(id)) throw new Error("无效的用量传输 ID");
  return path.join(transferDirectory(homeDir), `${id}.bin`);
}

async function remove(homeDir, id) {
  await fs.rm(transferFile(homeDir, id), { force: true });
}

async function pruneExpiredTransfers(directory) {
  const cutoff = Date.now() - TRANSFER_TTL_MS;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".bin") || !TRANSFER_ID.test(entry.name.slice(0, -4))) continue;
    const file = path.join(directory, entry.name);
    // 另一个窗口可能已经删掉了同一文件。
    const info = await fs.stat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && info.mtimeMs < cutoff) await fs.rm(file, { force: true });
  }
}

async function start(homeDir, stats, compress) {
  const json = Buffer.from(JSON.stringify(stats));
  if (json.length > MAX_USAGE_BYTES) throw new Error("用量统计结果超过传输上限");
  const bytes = compress ? gzipSync(json) : json;
  if (bytes.length > MAX_USAGE_BYTES) throw new Error("用量统计结果超过传输上限");
  const response = { encoding: compress ? "gzip" : "utf8", size: bytes.length,
    chunk: bytes.subarray(0, CHUNK_BYTES).toString("base64") };
  if (bytes.length <= CHUNK_BYTES) return response;

  const directory = transferDirectory(homeDir);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await pruneExpiredTransfers(directory);
  const id = randomUUID();
  await fs.writeFile(transferFile(homeDir, id), bytes, { flag: "wx", mode: 0o600 });
  return { ...response, id };
}

async function read(homeDir, id, offset) {
  if (!Number.isSafeInteger(offset) || offset < CHUNK_BYTES || offset % CHUNK_BYTES !== 0) {
    throw new Error("无效的用量分段位置");
  }
  const file = transferFile(homeDir, id);
  if (!(await fs.lstat(file)).isFile()) throw new Error("无效的用量分段文件");
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (offset >= size) throw new Error("无效的用量分段位置");
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead !== chunk.length) throw new Error("用量分段读取不完整");
    return { offset, chunk: chunk.toString("base64") };
  } finally {
    await handle.close();
  }
}

module.exports = { start, read, remove };
