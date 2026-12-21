import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import type { NewsItem, NewsSourceFeed, NewsSourceHit, NewsSourceKind } from "../src/lib/types.ts";
import { cached, peekCached, putCached, remember } from "./cache.ts";
import { getStoredNewsFeed, saveStoredNewsFeed } from "./db.ts";

const FEED_TTL = 15 * 60_000;
const FEED_SWR_MS = 12 * 60 * 60_000; // serve stale news feeds immediately up to 12h while refreshing in background
const AVATAR_TTL = 24 * 60 * 60_000;
const IMAGE_TTL = 24 * 60 * 60_000;
const FETCH_TIMEOUT = 9_000;
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_AVATAR_BYTES = 1 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const UA = "Longform/0.1 (+https://github.com/Amadeus415/longform)";

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  cdataPropName: "#cdata",
  trimValues: true,
});

const HN_FEEDS: Record<string, { title: string; tag: string; siteUrl: string }> = {
  front_page: { title: "Hacker News", tag: "front_page", siteUrl: "https://news.ycombinator.com" },
  show: { title: "Show HN", tag: "show_hn", siteUrl: "https://news.ycombinator.com/show" },
  ask: { title: "Ask HN", tag: "ask_hn", siteUrl: "https://news.ycombinator.com/ask" },
};

export function parseSourceId(id: string): { kind: NewsSourceKind; ref: string } | null {
  if (id.startsWith("bsky:")) {
    const handle = id.slice(5).trim().toLowerCase().replace(/^@/, "");
    if (/^[a-z0-9][a-z0-9.-]{1,120}$/.test(handle) && handle.includes(".")) return { kind: "bsky", ref: handle };
    return null;
  }
  if (id.startsWith("hn:")) {
    const ref = id.slice(3).trim();
    return ref in HN_FEEDS ? { kind: "hn", ref } : null;
  }
  if (id.startsWith("rss:")) {
    const url = id.slice(4).trim();
    return isSafeHttpUrl(url) ? { kind: "rss", ref: url } : null;
  }
  return null;
}

export function isPublicIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(clean);
  if (version === 4) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a >= 224) return false; // multicast / reserved
    return true;
  }
  if (version === 6) {
    if (clean === "::" || clean === "::1") return false;
    if (clean.startsWith("::ffff:")) return isPublicIp(clean.slice(7));
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(clean)) return false;
    return true;
  }
  return false;
}

export function isSafeHttpUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (isIP(host)) return isPublicIp(host);
  return true;
}

async function assertSafeUrl(raw: string): Promise<{ url: URL; pinnedIp: string; family: 4 | 6 }> {
  if (!isSafeHttpUrl(raw)) throw new Error("Blocked unsafe URL");
  const u = new URL(raw);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const ipVer = isIP(host);
  if (ipVer === 4 || ipVer === 6) {
    return { url: u, pinnedIp: host, family: ipVer };
  }
  const records = await lookup(host, { all: true });
  if (!records.length || records.some((r) => !isPublicIp(r.address))) {
    throw new Error("Blocked private network target");
  }
  const first = records[0];
  return { url: u, pinnedIp: first.address, family: first.family === 6 ? 6 : 4 };
}

/**
 * Perform one HTTP(S) GET pinned directly to the already-validated public IP address
 * (preserving TLS SNI and Host header) so DNS rebinding between lookup and connect is impossible!
 */
async function pinnedHttpGet(
  url: URL,
  pinnedIp: string,
  family: 4 | 6,
  headers: Record<string, string>,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; contentType: string; status: number; location?: string }> {
  const isHttps = url.protocol === "https:";
  const mod = isHttps ? await import("node:https") : await import("node:http");
  return new Promise((resolve, reject) => {
    const opts: import("node:https").RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { "User-Agent": UA, "Accept-Encoding": "gzip, deflate, br", Host: url.host, ...headers },
      timeout: FETCH_TIMEOUT,
      ...(isHttps ? { servername: url.hostname } : {}),
      lookup: ((_hostname: string, lookupOpts: unknown, cb: (...args: unknown[]) => void) => {
        const all = typeof lookupOpts === "object" && lookupOpts !== null && (lookupOpts as { all?: boolean }).all;
        if (all) cb(null, [{ address: pinnedIp, family }]);
        else cb(null, pinnedIp, family);
      }) as import("node:net").LookupFunction,
    };
    const req = mod.request(opts, (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ bytes: new Uint8Array(0), contentType, status, location });
          return;
        }
        const contentLength = Number(res.headers["content-length"] ?? 0);
        if (contentLength > maxBytes) {
          res.destroy();
          reject(new Error("Response too large"));
          return;
        }
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip") {
          const gunzip = createGunzip();
          res.pipe(gunzip);
          stream = gunzip;
        } else if (encoding === "deflate") {
          const inflate = createInflate();
          res.pipe(inflate);
          stream = inflate;
        } else if (encoding === "br") {
          const brotli = createBrotliDecompress();
          res.pipe(brotli);
          stream = brotli;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          res.destroy();
          if (stream !== res && "destroy" in stream && typeof (stream as { destroy?: () => void }).destroy === "function") {
            (stream as { destroy: () => void }).destroy();
          }
          reject(err);
        };
        stream.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          if (received > maxBytes) {
            fail(new Error("Response too large"));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ bytes: new Uint8Array(Buffer.concat(chunks)), contentType, status, location });
        });
        res.on("error", fail);
        if (stream !== res) stream.on("error", fail);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

async function safeFetch(url: string, headers: Record<string, string>, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string; status: number; ok: boolean }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { url: parsed, pinnedIp, family } = await assertSafeUrl(current);
    const res = await pinnedHttpGet(parsed, pinnedIp, family, headers, maxBytes);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location || hop === MAX_REDIRECTS) throw new Error("Too many redirects");
      current = new URL(res.location, current).toString();
      continue;
    }
    return {
      bytes: res.bytes,
      contentType: res.contentType,
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
    };
  }
  throw new Error("Too many redirects");
}

async function safeFetchText(url: string, headers: Record<string, string> = {}, maxBytes = MAX_FEED_BYTES): Promise<{ text: string; status: number; ok: boolean }> {
  const res = await safeFetch(url, headers, maxBytes);
  return { text: new TextDecoder().decode(res.bytes), status: res.status, ok: res.ok };
}

const inflightNewsRevalidate = new Set<string>();

async function fetchAndStoreNewsFeed(
  sourceId: string,
  parsed: { kind: NewsSourceKind; ref: string },
  options?: { background?: boolean },
): Promise<NewsSourceFeed> {
  const feed =
    parsed.kind === "bsky"
      ? await fetchBlueskyFeed(sourceId, parsed.ref)
      : parsed.kind === "hn"
        ? await fetchHackerNewsFeed(sourceId, parsed.ref)
        : await fetchRssFeed(sourceId, parsed.ref);
  saveStoredNewsFeed(feed, { touchAccess: !options?.background });
  putCached(`news:${sourceId}`, FEED_TTL, feed, "feeds");
  return feed;
}

function triggerBackgroundNewsRefresh(sourceId: string, parsed: { kind: NewsSourceKind; ref: string }): void {
  if (inflightNewsRevalidate.has(sourceId)) return;
  inflightNewsRevalidate.add(sourceId);
  fetchAndStoreNewsFeed(sourceId, parsed, { background: true })
    .catch(() => {})
    .finally(() => inflightNewsRevalidate.delete(sourceId));
}

export async function getNewsSourceFeed(
  sourceId: string,
  options?: { background?: boolean; force?: boolean },
): Promise<NewsSourceFeed> {
  const parsed = parseSourceId(sourceId);
  if (!parsed) throw new Error("Invalid news source ID");

  if (options?.background || options?.force) {
    return fetchAndStoreNewsFeed(sourceId, parsed, { background: options?.background });
  }

  const now = Date.now();
  const mem = peekCached<NewsSourceFeed>(`news:${sourceId}`, "feeds");
  if (mem) {
    if (!mem.stale) return mem.value;
    if (now - (mem.value.fetchedAt ?? 0) < FEED_SWR_MS) {
      triggerBackgroundNewsRefresh(sourceId, parsed);
      return mem.value;
    }
  }

  const stored = getStoredNewsFeed(sourceId, { touchAccess: true });
  if (stored) {
    const age = now - stored.fetchedAt;
    if (age < FEED_TTL) {
      const remainingTtl = Math.max(5_000, FEED_TTL - age);
      putCached(`news:${sourceId}`, remainingTtl, stored.feed, "feeds");
      return stored.feed;
    }
    if (age < FEED_SWR_MS) {
      triggerBackgroundNewsRefresh(sourceId, parsed);
      return stored.feed;
    }
  }

  return cached(
    `news:${sourceId}`,
    FEED_TTL,
    async () => {
      try {
        return await fetchAndStoreNewsFeed(sourceId, parsed, { background: false });
      } catch (error) {
        if (stored) return stored.feed;
        throw error;
      }
    },
    { namespace: "feeds", staleOnError: true, negativeTtlMs: 30_000 },
  );
}

// ---------- Bluesky (public AppView, no auth required) ----------

async function fetchBlueskyFeed(sourceId: string, handle: string): Promise<NewsSourceFeed> {
  const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(handle)}&limit=30`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  if (!res.ok) throw new Error(`Bluesky returned ${res.status}`);
  const data = (await res.json()) as any;
  const feedEntries: any[] = Array.isArray(data.feed) ? data.feed : [];

  // Prefer profile info from the author's own post; fall back to a profile lookup if all recent items are reposts.
  let author = feedEntries.find((e) => e.post?.author?.handle?.toLowerCase() === handle)?.post?.author;
  if (!author) {
    const profRes = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    }).catch(() => null);
    if (profRes?.ok) author = await profRes.json().catch(() => null);
  }

  const sourceTitle = cleanText(author?.displayName || handle);
  const avatar: string | undefined = typeof author?.avatar === "string" ? author.avatar : undefined;
  if (avatar) remember(`news-avatar:${sourceId}`, AVATAR_TTL, avatar);

  const items: NewsItem[] = [];
  for (const entry of feedEntries) {
    const post = entry?.post;
    const record = post?.record;
    if (!post?.uri || !record) continue;

    const postAuthor = post.author ?? {};
    const postHandle: string = postAuthor.handle ?? handle;
    const rkey = String(post.uri).split("/").pop() ?? "";
    const postUrl = `https://bsky.app/profile/${postHandle}/post/${rkey}`;
    const rawText = cleanSocialText(record.text ?? "");
    const isRepost = Boolean(entry.reason?.$type?.includes("reasonRepost"));
    const isReply = Boolean(entry.reply || record.reply);

    const external = post.embed?.external ?? post.embed?.media?.external;
    const facetLink = firstBlueskyFacetLink(record.facets);
    const linkUrl =
      (typeof external?.uri === "string" && isSafeHttpUrl(external.uri) ? external.uri : undefined) ?? facetLink;
    const linkTitle = cleanText(external?.title ?? "");
    const linkDesc = cleanRssText(external?.description ?? "");
    const image = safeUrl(
      external?.thumb ??
        post.embed?.images?.[0]?.thumb ??
        post.embed?.media?.images?.[0]?.thumb ??
        post.embed?.thumbnail ??
        post.embed?.media?.thumbnail,
    );

    const quotedRecord = post.embed?.record?.value
      ? post.embed.record
      : post.embed?.record?.record?.value
        ? post.embed.record.record
        : null;
    const quotedText = quotedRecord?.value?.text ? cleanSocialText(quotedRecord.value.text) : undefined;
    const quotedAuthor = quotedRecord?.author?.displayName || quotedRecord?.author?.handle || undefined;

    const primaryUrl = linkUrl ?? postUrl;
    const title = linkTitle || headlineFrom(rawText || linkDesc || quotedText || "Post");
    const body = chooseSocialBody(rawText, title, linkDesc, quotedText);
    const published = toIso(record.createdAt ?? post.indexedAt);
    if (!published || (!title && !body)) continue;

    items.push({
      id: `bsky:${post.uri}`,
      sourceId,
      sourceTitle,
      sourceKind: "bsky",
      author: cleanText(postAuthor.displayName || postHandle),
      handle: `@${postHandle}`,
      title,
      text: body,
      url: primaryUrl,
      discussionUrl: linkUrl ? postUrl : undefined,
      domain: domainOf(primaryUrl),
      ...(image ? { image } : {}),
      published,
      isRepost,
      isReply,
      quotedText,
      quotedAuthor,
    });
  }

  return {
    id: sourceId,
    kind: "bsky",
    title: sourceTitle,
    handle: `@${handle}`,
    siteUrl: `https://bsky.app/profile/${handle}`,
    avatar,
    items,
    fetchedAt: Date.now(),
  };
}

// ---------- Hacker News (Algolia public API) ----------

async function fetchHackerNewsFeed(sourceId: string, ref: string): Promise<NewsSourceFeed> {
  const cfg = HN_FEEDS[ref];
  const url = `https://hn.algolia.com/api/v1/search?tags=${cfg.tag}&hitsPerPage=30`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  if (!res.ok) throw new Error(`Hacker News returned ${res.status}`);
  const data = (await res.json()) as any;
  const hits: any[] = Array.isArray(data.hits) ? data.hits : [];

  const items: NewsItem[] = hits
    .map((hit): NewsItem | null => {
      const id = String(hit.objectID ?? "");
      const title = cleanText(hit.title ?? "");
      if (!id || !title) return null;
      const discussionUrl = `https://news.ycombinator.com/item?id=${id}`;
      const primaryUrl = typeof hit.url === "string" && isSafeHttpUrl(hit.url) ? hit.url : discussionUrl;
      const text = stripHtml(hit.story_text ?? "") || title;
      const published = toIso(hit.created_at);
      if (!published) return null;
      return {
        id: `hn:${id}`,
        sourceId,
        sourceTitle: cfg.title,
        sourceKind: "hn",
        author: cleanText(hit.author ?? "HN"),
        title,
        text,
        url: primaryUrl,
        discussionUrl: primaryUrl !== discussionUrl ? discussionUrl : undefined,
        domain: domainOf(primaryUrl),
        published,
      };
    })
    .filter((x): x is NewsItem => x !== null);

  return {
    id: sourceId,
    kind: "hn",
    title: cfg.title,
    siteUrl: cfg.siteUrl,
    items,
    fetchedAt: Date.now(),
  };
}

// ---------- RSS / Atom (any public feed) ----------

async function fetchRssFeed(sourceId: string, feedUrl: string): Promise<NewsSourceFeed> {
  const res = await safeFetchText(feedUrl, {
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
  });
  if (!res.ok) throw new Error(`Feed returned ${res.status}`);
  const parsed = parseXmlFeed(res.text, sourceId, feedUrl);
  if (parsed.avatar) remember(`news-avatar:${sourceId}`, AVATAR_TTL, parsed.avatar);
  return parsed;
}

export function parseXmlFeed(rawXml: string, sourceId: string, feedUrl: string): NewsSourceFeed {
  const doc = xml.parse(rawXml);
  const channel = doc?.rss?.channel ?? doc?.["rdf:RDF"]?.channel;
  const atom = doc?.feed;

  if (channel) {
    const rawItems = [channel.item ?? doc?.["rdf:RDF"]?.item ?? []].flat().filter(Boolean);
    const title = cleanText(textOf(channel.title) || domainOf(feedUrl) || feedUrl);
    const siteUrl = firstHref(channel.link) || originOf(feedUrl);
    const avatar = safeUrl(textOf(channel.image?.url));

    const items = rawItems
      .slice(0, 30)
      .map((entry: any): NewsItem | null => {
        const itemTitle = cleanText(textOf(entry.title));
        const link = firstHref(entry.link) || safeUrl(textOf(entry.guid)) || siteUrl || feedUrl;
        const rawSummary = textOf(entry.description) || textOf(entry["content:encoded"]) || textOf(entry.summary);
        const rawHtml = [textOf(entry["content:encoded"]), textOf(entry.description), textOf(entry.summary)].filter(Boolean).join(" ");
        const body = cleanRssText(stripHtml(rawSummary));
        const image = extractRssImage(entry, rawHtml, link);
        const published = toIso(textOf(entry.pubDate) || textOf(entry["dc:date"]) || textOf(entry.published) || textOf(entry.updated));
        const id = textOf(entry.guid) || link || `${sourceId}:${itemTitle}`;
        if (!published || (!itemTitle && !body)) return null;
        return {
          id: `rss:${id}`,
          sourceId,
          sourceTitle: title,
          sourceKind: "rss",
          author: cleanText(textOf(entry["dc:creator"]) || textOf(entry.author?.name ?? entry.author) || title),
          title: itemTitle || headlineFrom(body),
          text: body || itemTitle,
          url: link,
          domain: domainOf(link),
          ...(image ? { image } : {}),
          published,
        };
      })
      .filter((x): x is NewsItem => x !== null);

    return { id: sourceId, kind: "rss", title, siteUrl, avatar, items, fetchedAt: Date.now() };
  }

  if (atom) {
    const rawEntries = [atom.entry ?? []].flat().filter(Boolean);
    const title = cleanText(textOf(atom.title) || domainOf(feedUrl) || feedUrl);
    const siteUrl = atomLink(atom.link, "alternate") || originOf(feedUrl);
    const avatar = safeUrl(textOf(atom.icon) || textOf(atom.logo));

    const items = rawEntries
      .slice(0, 30)
      .map((entry: any): NewsItem | null => {
        const itemTitle = cleanText(textOf(entry.title));
        const link = atomLink(entry.link, "alternate") || firstHref(entry.link) || siteUrl || feedUrl;
        const rawSummary = textOf(entry.summary) || textOf(entry.content);
        const rawHtml = [textOf(entry.content), textOf(entry.summary)].filter(Boolean).join(" ");
        const body = cleanRssText(stripHtml(rawSummary));
        const image = extractRssImage(entry, rawHtml, link);
        const published = toIso(textOf(entry.published) || textOf(entry.updated));
        const id = textOf(entry.id) || link || `${sourceId}:${itemTitle}`;
        if (!published || (!itemTitle && !body)) return null;
        return {
          id: `rss:${id}`,
          sourceId,
          sourceTitle: title,
          sourceKind: "rss",
          author: cleanText(textOf(entry.author?.name ?? entry.author) || title),
          title: itemTitle || headlineFrom(body),
          text: body || itemTitle,
          url: link,
          domain: domainOf(link),
          ...(image ? { image } : {}),
          published,
        };
      })
      .filter((x): x is NewsItem => x !== null);

    return { id: sourceId, kind: "rss", title, siteUrl, avatar, items, fetchedAt: Date.now() };
  }

  throw new Error("URL did not return a recognized RSS or Atom feed");
}

// ---------- Discovery: search Bluesky, RSS/Atom URL, website auto-discovery, Mastodon, Substack, HN ----------

export async function findNewsSources(query: string): Promise<NewsSourceHit[]> {
  const q = query.trim();
  if (!q) return [];
  return cached(`news-find:${q.toLowerCase()}`, 30 * 60_000, async () => {
    // 1. Hacker News shortcut
    if (/^(hn|hacker\s*news)$/i.test(q)) {
      return Object.entries(HN_FEEDS).map(([key, cfg]) => ({
        id: `hn:${key}`,
        kind: "hn" as const,
        title: cfg.title,
        about: "Public Hacker News stories",
        siteUrl: cfg.siteUrl,
      }));
    }

    // 2. Mastodon handle: @user@instance.tld -> https://instance.tld/@user.rss
    const masto = q.match(/^@?([\w.-]+)@([a-z0-9.-]+\.[a-z]{2,})$/i);
    if (masto) {
      const feedUrl = `https://${masto[2]}/@${masto[1]}.rss`;
      const hit = await probeRssHit(feedUrl);
      if (hit) return [hit];
    }

    // 3. Bluesky profile URL: https://bsky.app/profile/<handle>
    const bskyUrl = q.match(/bsky\.app\/profile\/([a-z0-9.-]+)/i);
    if (bskyUrl) {
      const hit = await resolveBlueskyProfile(bskyUrl[1]);
      if (hit) return [hit];
    }

    // 4. Direct URL or domain: try RSS/Atom directly, or discover <link rel="alternate"> from HTML, and also check if it's a Bluesky domain handle.
    const looksLikeUrl = /^https?:\/\//i.test(q) || (!/\s/.test(q) && /\.[a-z]{2,}(\/|$)/i.test(q) && !q.startsWith("@"));
    if (looksLikeUrl) {
      const normalizedUrl = /^https?:\/\//i.test(q) ? q : `https://${q}`;
      const results: NewsSourceHit[] = [];
      const [rssHit, bskyHit] = await Promise.all([
        discoverRssFromUrl(normalizedUrl).catch(() => null),
        !/\/.+/.test(q.replace(/^https?:\/\//i, "")) ? resolveBlueskyProfile(q.replace(/^https?:\/\//i, "").replace(/\/$/, "")).catch(() => null) : Promise.resolve(null),
      ]);
      if (rssHit) results.push(rssHit);
      if (bskyHit) results.push(bskyHit);
      if (results.length) return results;
    }

    // 5. Bluesky @handle or free-text search
    const cleanQ = q.replace(/^@/, "");
    const searchUrl = `https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead?q=${encodeURIComponent(cleanQ)}&limit=8`;
    const res = await fetch(searchUrl, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
    if (!res.ok) throw new Error(`Bluesky search returned ${res.status}`);
    const data = (await res.json()) as any;
    const actors: any[] = Array.isArray(data.actors) ? data.actors : [];
    return actors
      .filter((a) => typeof a.handle === "string")
      .map((a): NewsSourceHit => ({
        id: `bsky:${a.handle.toLowerCase()}`,
        kind: "bsky",
        title: cleanText(a.displayName || a.handle),
        handle: `@${a.handle}`,
        about: "Bluesky · public feed",
        siteUrl: `https://bsky.app/profile/${a.handle}`,
        avatar: typeof a.avatar === "string" ? a.avatar : undefined,
      }));
  });
}

async function resolveBlueskyProfile(handle: string): Promise<NewsSourceHit | null> {
  const clean = handle.trim().toLowerCase().replace(/^@/, "");
  const res = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(clean)}`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) return null;
  const a = (await res.json()) as any;
  if (!a?.handle) return null;
  return {
    id: `bsky:${String(a.handle).toLowerCase()}`,
    kind: "bsky",
    title: cleanText(a.displayName || a.handle),
    handle: `@${a.handle}`,
    about: cleanText(a.description || "Bluesky · public feed").slice(0, 110),
    siteUrl: `https://bsky.app/profile/${a.handle}`,
    avatar: typeof a.avatar === "string" ? a.avatar : undefined,
  };
}

async function discoverRssFromUrl(url: string): Promise<NewsSourceHit | null> {
  if (!isSafeHttpUrl(url)) return null;
  const direct = await probeRssHit(url);
  if (direct) return direct;

  // Fetch the page HTML and look for <link rel="alternate" type="application/rss+xml|atom+xml">.
  const res = await safeFetchText(url, {}, 512 * 1024);
  if (!res.ok) return null;
  const html = res.text.slice(0, 100_000);
  const candidates: string[] = [];
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    if (!/rel=["'][^"']*alternate/i.test(tag)) continue;
    if (!/type=["']application\/(rss|atom)\+xml/i.test(tag)) continue;
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
    if (href) {
      try {
        candidates.push(new URL(href, url).toString());
      } catch {}
    }
  }
  // Substack & common blog paths
  const origin = originOf(url);
  if (origin) candidates.push(`${origin}/feed`, `${origin}/rss.xml`, `${origin}/feed.xml`);

  for (const candidate of [...new Set(candidates)].slice(0, 4)) {
    const hit = await probeRssHit(candidate);
    if (hit) return hit;
  }
  return null;
}

async function probeRssHit(feedUrl: string): Promise<NewsSourceHit | null> {
  if (!isSafeHttpUrl(feedUrl)) return null;
  const res = await safeFetchText(feedUrl, {
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9",
  }).catch(() => null);
  if (!res?.ok) return null;
  if (!/<(rss|feed|rdf:RDF)\b/i.test(res.text.slice(0, 1200))) return null;
  const parsed = parseXmlFeed(res.text, `rss:${feedUrl}`, feedUrl);
  return {
    id: `rss:${feedUrl}`,
    kind: "rss",
    title: parsed.title,
    about: `${domainOf(parsed.siteUrl || feedUrl) ?? "RSS"} · ${parsed.items.length} recent items`,
    siteUrl: parsed.siteUrl,
    avatar: parsed.avatar,
  };
}

// ---------- Avatar proxy ----------

export function getNewsAvatarImage(sourceId: string): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  const parsed = parseSourceId(sourceId);
  if (!parsed) return Promise.resolve(null);
  return cached(`news-avatar-bytes:${sourceId}`, AVATAR_TTL, async () => {
    const cachedAvatar =
      peekCached<string>(`news-avatar:${sourceId}`)?.value ??
      peekCached<NewsSourceFeed>(`news:${sourceId}`, "feeds")?.value.avatar ??
      getStoredNewsFeed(sourceId)?.feed.avatar ??
      null;
    const candidates: string[] = [];
    if (cachedAvatar && isSafeHttpUrl(cachedAvatar)) candidates.push(cachedAvatar);

    if (parsed.kind === "bsky" && !candidates.length) {
      const profile = await resolveBlueskyProfile(parsed.ref).catch(() => null);
      if (profile?.avatar && isSafeHttpUrl(profile.avatar)) candidates.push(profile.avatar);
    } else if (parsed.kind === "hn") {
      candidates.push("https://news.ycombinator.com/y18.svg");
    } else if (parsed.kind === "rss") {
      const domain = domainOf(parsed.ref);
      if (domain) {
        candidates.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`);
        const root = domain.replace(/^(?:feeds|rss|blog|newsletter)\./i, "");
        if (root && root !== domain) {
          candidates.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(root)}&sz=128`);
        }
      }
    }

    for (const url of candidates) {
      try {
        const res = await safeFetch(url, { Accept: "image/*" }, MAX_AVATAR_BYTES);
        const mediaType = res.contentType.split(";")[0].trim().toLowerCase();
        if (!res.ok || !mediaType.startsWith("image/")) continue;
        const buf = new ArrayBuffer(res.bytes.byteLength);
        new Uint8Array(buf).set(res.bytes);
        return { bytes: buf, type: mediaType };
      } catch {
        // Fall through to next candidate (e.g. favicon fallback if feed image fails).
      }
    }
    return null;
  });
}

/**
 * Proxy a story's editorial image by (sourceId, itemId) using only image URLs parsed by this server
 * (never arbitrary user-supplied URLs), preserving strict CSP and preventing open-proxy / SSRF abuse.
 */
export function getNewsItemImage(sourceId: string, itemId: string): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  if (!parseSourceId(sourceId) || !itemId || itemId.length > 512) return Promise.resolve(null);
  const feed =
    peekCached<NewsSourceFeed>(`news:${sourceId}`, "feeds")?.value ??
    getStoredNewsFeed(sourceId)?.feed ??
    null;
  const imageUrl = feed?.items.find((it) => it.id === itemId)?.image;
  if (!imageUrl || !isSafeHttpUrl(imageUrl)) return Promise.resolve(null);

  return cached(`news-img-bytes:${sourceId}:${itemId}`, IMAGE_TTL, async () => {
    try {
      const res = await safeFetch(imageUrl, { Accept: "image/avif,image/webp,image/*,*/*;q=0.5" }, MAX_IMAGE_BYTES);
      const mediaType = res.contentType.split(";")[0].trim().toLowerCase();
      if (!res.ok || !mediaType.startsWith("image/") || mediaType === "image/svg+xml") return null;
      const buf = new ArrayBuffer(res.bytes.byteLength);
      new Uint8Array(buf).set(res.bytes);
      return { bytes: buf, type: mediaType };
    } catch {
      return null;
    }
  });
}

// ---------- Helpers ----------

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj["#cdata"] === "string") return obj["#cdata"];
    if (typeof obj["#text"] === "string") return obj["#text"];
  }
  return "";
}

function firstHref(value: unknown): string {
  if (typeof value === "string") return safeUrl(value) ?? "";
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = firstHref(v);
      if (found) return found;
    }
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj["@_href"] === "string") return safeUrl(obj["@_href"]) ?? "";
    if (typeof obj.href === "string") return safeUrl(obj.href) ?? "";
  }
  return "";
}

function atomLink(value: unknown, rel: string): string {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  for (const item of list) {
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const r = obj["@_rel"] ?? obj.rel;
      const href = obj["@_href"] ?? obj.href;
      if ((!r || r === rel) && typeof href === "string") {
        const ok = safeUrl(href);
        if (ok) return ok;
      }
    }
  }
  return "";
}

function safeUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return isSafeHttpUrl(trimmed) ? trimmed : undefined;
}

function originOf(raw: string): string | undefined {
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

export function domainOf(raw: string): string | undefined {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function toIso(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

export function stripHtml(raw: string): string {
  return cleanText(
    decodeEntities(
      raw
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, " ")
        .replace(/<[^>]+>/g, " "),
    ),
  );
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Remove bare URLs, shortlinks, and trailing "Read more:" stubs from social wire posts. */
export function cleanSocialText(raw: string): string {
  return cleanText(
    raw
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/\b(?:www\.[a-z0-9.-]+\/\S*|(?:reut\.rs|bloom\.bg|nyti\.ms|on\.ft\.com|wapo\.st|econ\.st|buff\.ly|bit\.ly|t\.co|bbc\.in|n\.pr|trib\.al|ti\.me|theverge\.com|arstechnica\.com|techcrunch\.com|wired\.com|404media\.co)\/\S*)/gi, " ")
      .replace(/(?:read more|more here|full story|link|story|details)\s*:\s*$/i, "")
      .replace(/[\s•|—–-]+$/, ""),
  );
}

/** Strip common RSS feed boilerplate ("The post ... appeared first on ...", trailing ellipses). */
export function cleanRssText(raw: string): string {
  return cleanText(
    raw
      .replace(/\bThe post\b[\s\S]*?\bappeared first on\b[^.]*\.?\s*$/i, "")
      .replace(/\bContinue reading\b[\s\S]*$/i, "")
      .replace(/\s*\[\s*(?:…|\.\.\.)\s*\]\s*$/, "…"),
  );
}

function chooseSocialBody(cleanedText: string, title: string, linkDesc: string, quotedText?: string): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const nt = norm(title);
  const nc = norm(cleanedText);
  const isDuplicateOfTitle = !nc || nc === nt || (nt.length >= 24 && (nc.startsWith(nt) || nt.startsWith(nc)) && Math.abs(nc.length - nt.length) < 24);
  if (isDuplicateOfTitle && linkDesc && norm(linkDesc) !== nt) {
    return linkDesc;
  }
  return cleanedText || linkDesc || quotedText || "";
}

function firstBlueskyFacetLink(facets: unknown): string | undefined {
  if (!Array.isArray(facets)) return undefined;
  for (const facet of facets) {
    const features = (facet as { features?: unknown })?.features;
    if (!Array.isArray(features)) continue;
    for (const feat of features) {
      const f = feat as { $type?: string; uri?: string };
      if (f?.$type === "app.bsky.richtext.facet#link" && typeof f.uri === "string" && isSafeHttpUrl(f.uri)) {
        return f.uri;
      }
    }
  }
  return undefined;
}

function extractRssImage(entry: Record<string, unknown>, rawHtml: string, baseUrl: string): string | undefined {
  const candidates: { url: string; width: number }[] = [];
  const pushCandidate = (rawUrl: unknown, rawWidth?: unknown) => {
    if (typeof rawUrl !== "string") return;
    let resolved = rawUrl.trim();
    if (!resolved) return;
    try {
      resolved = new URL(resolved, baseUrl).toString();
    } catch {
      return;
    }
    if (!isSafeHttpUrl(resolved) || isTrackingImage(resolved)) return;
    const width = Number(rawWidth ?? 0);
    candidates.push({ url: resolved, width: Number.isFinite(width) && width > 0 ? width : 0 });
  };

  const inspectMediaList = (node: unknown) => {
    const list = Array.isArray(node) ? node : node ? [node] : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const type = String(obj["@_type"] ?? obj.type ?? "").toLowerCase();
      const medium = String(obj["@_medium"] ?? obj.medium ?? "").toLowerCase();
      const url = obj["@_url"] ?? obj.url;
      if (type && !type.startsWith("image/")) continue;
      if (medium && medium !== "image") continue;
      if (!type && typeof url === "string" && /\.(mp3|m4a|mp4|wav|ogg|pdf)(?:$|\?)/i.test(url)) continue;
      pushCandidate(url, obj["@_width"] ?? obj.width);
    }
  };

  inspectMediaList(entry["media:content"]);
  inspectMediaList(entry["media:thumbnail"]);
  inspectMediaList(entry.enclosure);
  const group = entry["media:group"] as Record<string, unknown> | undefined;
  if (group && typeof group === "object") {
    inspectMediaList(group["media:content"]);
    inspectMediaList(group["media:thumbnail"]);
  }

  if (candidates.length) {
    candidates.sort((a, b) => b.width - a.width);
    return candidates[0].url;
  }

  // Fallback: first substantive <img> tag inside RSS description/content HTML.
  const imgTags = rawHtml.match(/<img\b[^>]*>/gi) ?? [];
  for (const tag of imgTags) {
    const src = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1];
    const w = Number(tag.match(/\bwidth=["']?(\d+)/i)?.[1] ?? 0);
    const h = Number(tag.match(/\bheight=["']?(\d+)/i)?.[1] ?? 0);
    if ((w > 0 && w < 80) || (h > 0 && h < 80)) continue;
    if (src) pushCandidate(decodeEntities(src), w);
  }
  return candidates[0]?.url;
}

function isTrackingImage(url: string): boolean {
  return /(?:pixel|beacon|tracker|feedburner|doubleclick|gravatar|emoji|spacer|1x1|blank\.gif|\.svg(?:$|\?))/i.test(url);
}

function headlineFrom(text: string): string {
  const cleaned = cleanText(text);
  if (cleaned.length <= 130) return cleaned;
  const firstSentence = cleaned.match(/^.{24,140}?[.!?](?=\s|$)/)?.[0];
  if (firstSentence) return firstSentence;
  return `${cleaned.slice(0, 128).trimEnd()}…`;
}
