import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workerPath = resolve(root, "dist/server/index.js");
const manifestPath = resolve(root, "dist/.openai/hosting.json");
const [manifestSource, packageSource, workerSource] = await Promise.all([
  readFile(manifestPath, "utf8"),
  readFile(resolve(root, "package.json"), "utf8"),
  readFile(workerPath, "utf8"),
]);
const manifest = JSON.parse(manifestSource);
const packageMetadata = JSON.parse(packageSource);
assert.match(packageMetadata.release_version, /^\d{4}\.\d{2}\.\d{2}\.\d{2}\.\d{2}$/);
assert.equal(manifest.project_id, "appgprj_6b19f33be88c8191bcd8e18a439635c3");
assert.ok(manifest.capabilities.includes("mcp"));
assert.doesNotMatch(workerSource, /from ["']@modelcontextprotocol\/client["']/);

const worker = await import(pathToFileURL(workerPath).href);
assert.equal(typeof worker.default?.fetch, "function");
assert.equal(worker.RELEASE_VERSION, packageMetadata.release_version);
console.log(`Site artifact valid: MCP manifest, Worker and release ${worker.RELEASE_VERSION}.`);
