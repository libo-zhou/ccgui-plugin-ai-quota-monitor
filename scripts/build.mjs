import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(root, "dist");
const manifest = JSON.parse(await readFile(resolve(root, "manifest.json"), "utf8"));

await mkdir(output, { recursive: true });
const sources = await Promise.all(["scripts/usage-summary.cjs", "src/quota-services.js", "src/usage-transport.js", "src/main.js"].map((path) => readFile(resolve(root, path), "utf8")));
const entry = sources.join("\n").replace(/^module\.exports = .*;$/m, "");
await writeFile(resolve(root, "main.js"), entry);
await writeFile(resolve(output, "main.js"), entry);
await copyFile(resolve(root, "manifest.json"), resolve(output, "manifest.json"));
await copyFile(resolve(root, "styles.css"), resolve(output, "styles.css"));
for (const screenshot of manifest.screenshots ?? []) {
  const target = resolve(output, screenshot);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(resolve(root, screenshot), target);
}
const [summary] = sources;
const pricing = (await readFile(resolve(root, "scripts/usage-pricing.cjs"), "utf8"))
  .replace('require("./usage-summary.cjs")', 'usageSummary')
  .replace('require("./pricing-snapshot.json")', await readFile(resolve(root, "scripts/pricing-snapshot.json"), "utf8"));
const transfer = await readFile(resolve(root, "scripts/usage-transfer.cjs"), "utf8");
const scanner = (await readFile(resolve(root, "scripts/usage-scanner.cjs"), "utf8"))
  .replace('require("./usage-summary.cjs")', () => '(() => { const module = { exports: {} };\n' + summary + '\nreturn module.exports; })()')
  .replace('require("./usage-pricing.cjs")', '(() => { const module = { exports: {} };\n' + pricing + '\nreturn module.exports; })()')
  .replace('require("./usage-transfer.cjs")', () => '(() => { const module = { exports: {} };\n' + transfer + '\nreturn module.exports; })()');
await writeFile(resolve(root, "usage-scanner.cjs"), scanner);
await writeFile(resolve(output, "usage-scanner.cjs"), scanner);
await mkdir(resolve(output, "scripts"), { recursive: true });
await writeFile(resolve(output, "scripts/usage-scanner.cjs"), scanner);

process.stdout.write("已从 src 生成本地安装入口及 dist 发布包（" + manifest.version + "）。\n");
