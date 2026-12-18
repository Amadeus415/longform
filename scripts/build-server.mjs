import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const distDir = join(root, "dist");
const esbuildBin = join(root, "node_modules", ".bin", "esbuild");

// 1. Precompile server/index.ts into a single Node 24 ESM bundle (zero tsx startup/memory overhead in production).
execFileSync(
  esbuildBin,
  [
    join(root, "server", "index.ts"),
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--target=node24",
    "--packages=external",
    `--outfile=${join(distDir, "server.mjs")}`,
  ],
  { stdio: "inherit" },
);

// 2. Pre-compress static web assets (.br at quality 11 + .gz at level 9) for zero-CPU serving in production.
const COMPRESSIBLE = new Set([".js", ".css", ".html", ".svg", ".webmanifest", ".json"]);

function walk(dir) {
  let count = 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      count += walk(full);
      continue;
    }
    if (name === "server.mjs" || !COMPRESSIBLE.has(extname(name)) || st.size < 512) continue;
    const raw = readFileSync(full);
    const br = brotliCompressSync(raw, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
    });
    const gz = gzipSync(raw, { level: 9 });
    if (br.length < raw.length) writeFileSync(`${full}.br`, br);
    if (gz.length < raw.length) writeFileSync(`${full}.gz`, gz);
    count++;
  }
  return count;
}

const compressedCount = walk(distDir);
console.log(`[build] Precompiled dist/server.mjs and pre-compressed ${compressedCount} static assets (.br + .gz)`);
