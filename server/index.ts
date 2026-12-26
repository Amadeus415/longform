import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { STARTER_PACKS } from "../src/lib/starter.ts";
import { app } from "./app.ts";
import { incompleteAuthError, isAuthEnabled } from "./auth.ts";
import { startBackgroundCrawler, stopBackgroundCrawler } from "./crawler.ts";
import { closeDb } from "./db.ts";
import { getJudgeStatus } from "./judge.ts";
import { warmAvatars } from "./youtube.ts";

// Load local .env automatically when present (ignored if missing; never overrides existing env vars).
for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile?.(file);
  } catch {}
}

const MIME: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

type PrecompressedAsset = {
  raw: Buffer;
  br: Buffer | null;
  gz: Buffer | null;
  type: string;
};

const distRoot = resolve("./dist");
const assetCache = new Map<string, PrecompressedAsset | null>();

function loadPrecompressed(relPath: string): PrecompressedAsset | null {
  if (assetCache.has(relPath)) return assetCache.get(relPath) ?? null;
  const clean = relPath.replace(/^\/+/, "");
  const full = resolve(distRoot, clean);
  if (!full.startsWith(distRoot + "/") || !existsSync(full)) {
    assetCache.set(relPath, null);
    return null;
  }
  const type = MIME[extname(full)];
  if (!type) {
    assetCache.set(relPath, null);
    return null;
  }
  const entry: PrecompressedAsset = {
    raw: readFileSync(full),
    br: existsSync(`${full}.br`) ? readFileSync(`${full}.br`) : null,
    gz: existsSync(`${full}.gz`) ? readFileSync(`${full}.gz`) : null,
    type,
  };
  assetCache.set(relPath, entry);
  return entry;
}

if (process.env.NODE_ENV === "production") {
  const sendPrecompressed = (c: Context, entry: PrecompressedAsset, cacheControl: string) => {
    const ae = (c.req.header("accept-encoding") ?? "").toLowerCase();
    const headers: Record<string, string> = {
      "Content-Type": entry.type,
      "Cache-Control": cacheControl,
      Vary: "Accept-Encoding",
    };
    if (entry.br && ae.includes("br")) {
      headers["Content-Encoding"] = "br";
      return c.body(new Uint8Array(entry.br), 200, headers);
    }
    if (entry.gz && ae.includes("gzip")) {
      headers["Content-Encoding"] = "gzip";
      return c.body(new Uint8Array(entry.gz), 200, headers);
    }
    return c.body(new Uint8Array(entry.raw), 200, headers);
  };

  // Serve immutable hashed /assets/* directly from memory with pre-compressed Brotli/gzip (zero disk I/O or CPU).
  app.get("/assets/*", (c, next) => {
    const entry = loadPrecompressed(c.req.path);
    if (!entry) return next();
    return sendPrecompressed(c, entry, "public, max-age=31536000, immutable");
  });

  // Serve index.html directly from memory with pre-compressed Brotli/gzip + no-cache.
  app.get("/", (c, next) => {
    const entry = loadPrecompressed("/index.html");
    if (!entry) return next();
    return sendPrecompressed(c, entry, "no-cache");
  });

  app.use("*", async (c, next) => {
    await next();
    if (
      c.req.path === "/index.html" ||
      c.req.path === "/sw.js" ||
      c.req.path === "/manifest.webmanifest"
    ) {
      c.header("Cache-Control", "no-cache");
    }
  });
  app.use("*", serveStatic({ root: "./dist" }));
  app.get("*", (c) => {
    const index = loadPrecompressed("/index.html");
    if (!index) return c.text("Not found", 404);
    return sendPrecompressed(c, index, "no-cache");
  });
}

const authError = incompleteAuthError();
if (authError) {
  console.error(`[auth] ${authError}`);
  process.exit(1);
}

const port = Number(process.env.PORT || 8787);
const server = serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, () => {
  const judge = getJudgeStatus();
  console.log(`Longform server on http://localhost:${port}`);
  console.log(
    judge.available
      ? `[judge] Gemini active (model=${judge.model}, dailyBudget=${judge.dailyBudget} videos/day)`
      : `[judge] Gemini inactive (set GEMINI_API_KEY to enable AI educational scoring; model=${judge.model})`,
  );
  if (!isAuthEnabled()) {
    console.log("[auth] No sign-in: anyone who can reach this port can use it. Set APP_PASSWORD or Google sign-in before putting it online.");
  }
  startBackgroundCrawler();
  warmAvatars(STARTER_PACKS.flatMap((p) => p.channels.map((c) => c.id)));
});

function shutdown(signal: string) {
  console.log(`[server] Received ${signal}, shutting down cleanly…`);
  stopBackgroundCrawler();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  setTimeout(() => {
    closeDb();
    process.exit(0);
  }, 5_000).unref?.();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
