import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { webAssets } from "../src/web-assets.js";

const root = new URL("../", import.meta.url);
const output = new URL("dist/", root);
const manifestPath = process.argv[2] || new URL(".openai/hosting.json", root);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (typeof manifest.project_id !== "string" || !manifest.project_id ||
    typeof manifest.d1 !== "string" || !/^[A-Za-z_]\w*$/.test(manifest.d1) || manifest.static) {
  throw new Error("A Sites Worker requires a registered project_id and a logical d1 binding.");
}
const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const assets = await Promise.all([...webAssets].map(async ([path, [file, type]]) => [
  path, { type, body: await readFile(new URL(`public/${file}`, root), "utf8") }
]));
const config = JSON.stringify({ assets, version, instanceId: manifest.project_id, binding: manifest.d1 });
await rm(output, { recursive: true, force: true });
await mkdir(new URL(".openai/", output), { recursive: true });
await build({
  stdin: {
    contents: `import { createSitesWorker } from "./src/sites/worker.js"; export default createSitesWorker(${config});`,
    resolveDir: fileURLToPath(root),
    sourcefile: "sites-entry.js"
  },
  outfile: fileURLToPath(new URL("server/index.js", output)),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: ["node:*"],
  charset: "utf8"
});
await writeFile(new URL(".openai/hosting.json", output), JSON.stringify(manifest, null, 2) + "\n");
await cp(new URL("src/sites/migrations/", root), new URL(".openai/drizzle/", output), { recursive: true });
console.log("Sites Worker and D1 migrations built in dist/.");
