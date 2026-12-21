import { useSyncExternalStore } from "react";
import { apiFetch } from "./api";
import { getState, setState } from "./store";
import type { NewsSource, NewsSourceFeed, NewsSourceHit } from "./types";

const STALE_AFTER = 20 * 60_000;
const FOREGROUND_COOLDOWN = 5 * 60_000;
const BATCH_CHUNK = 50;
const PARALLEL_FALLBACK = 6;

type Status = { pending: number; failed: string[] };
let status: Status = { pending: 0, failed: [] };
const listeners = new Set<() => void>();

function setStatus(next: Partial<Status>) {
  status = { ...status, ...next };
  listeners.forEach((l) => l());
}

export function useNewsStatus(): Status {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => status);
}

let running: Promise<void> | null = null;
let queuedRerun: { force: boolean } | null = null;
let lastCheckedAt = 0;

/**
 * Fetch every news source whose cached feed is missing or stale in ONE batched compressed HTTP request
 * (`/api/news/batch`), applying one atomic state update so daily brief clustering runs once instead of N times.
 */
export function refreshNews(force = false): Promise<void> {
  if (running) {
    // Queue a single follow-up check so newly added sources or manual refreshes are never silently dropped.
    queuedRerun = { force: Boolean(queuedRerun?.force || force) };
    return running;
  }
  const now = Date.now();
  const { newsSources, newsFeeds } = getState();
  const hasMissing = newsSources.some((s) => !newsFeeds[s.id]);
  if (!force && !hasMissing && now - lastCheckedAt < FOREGROUND_COOLDOWN) {
    return Promise.resolve();
  }

  const due = newsSources.filter((s) => force || !newsFeeds[s.id] || now - newsFeeds[s.id].fetchedAt > STALE_AFTER);
  if (!due.length) {
    lastCheckedAt = now;
    return Promise.resolve();
  }

  lastCheckedAt = now;
  setStatus({ pending: due.length, failed: [] });
  const titleById = new Map(due.map((s) => [s.id, s.title || s.id]));
  const failed: string[] = [];

  const chunks: typeof due[] = [];
  for (let i = 0; i < due.length; i += BATCH_CHUNK) chunks.push(due.slice(i, i + BATCH_CHUNK));

  running = (async () => {
    try {
      for (const chunk of chunks) {
        try {
          const res = await apiFetch("/api/news/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: chunk.map((s) => s.id), force }),
          });
          if (!res.ok) throw new Error(String(res.status));
          const data = (await res.json()) as { feeds: Record<string, NewsSourceFeed>; failed: string[] };
          const received = data.feeds ?? {};
          const receivedAt = Date.now();
          if (Object.keys(received).length) {
            setState((s) => {
              const nextFeeds = { ...s.newsFeeds };
              for (const [id, feed] of Object.entries(received)) {
                nextFeeds[id] = { ...feed, fetchedAt: feed.fetchedAt || receivedAt };
              }
              const nextSources = s.newsSources.map((src) => {
                const feed = received[src.id];
                return feed
                  ? {
                      ...src,
                      title: feed.title || src.title,
                      handle: feed.handle ?? src.handle,
                      siteUrl: feed.siteUrl ?? src.siteUrl,
                      avatar: feed.avatar ?? src.avatar,
                    }
                  : src;
              });
              return { newsFeeds: nextFeeds, newsSources: nextSources };
            });
          }
          for (const id of data.failed ?? []) {
            failed.push(titleById.get(id) ?? id);
          }
        } catch {
          // Fallback to per-source requests if batch endpoint fails transiently.
          const queue = [...chunk];
          const collected: Record<string, NewsSourceFeed> = {};
          const worker = async () => {
            for (let source = queue.shift(); source; source = queue.shift()) {
              try {
                const res = await apiFetch(`/api/news/source?id=${encodeURIComponent(source.id)}`, force ? { cache: "reload" } : undefined);
                if (!res.ok) throw new Error(String(res.status));
                const feed = (await res.json()) as NewsSourceFeed;
                collected[feed.id] = { ...feed, fetchedAt: Date.now() };
              } catch {
                failed.push(source.title || source.id);
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(PARALLEL_FALLBACK, chunk.length) }, worker));
          if (Object.keys(collected).length) {
            setState((s) => ({
              newsFeeds: { ...s.newsFeeds, ...collected },
              newsSources: s.newsSources.map((src) => {
                const feed = collected[src.id];
                return feed
                  ? {
                      ...src,
                      title: feed.title || src.title,
                      handle: feed.handle ?? src.handle,
                      siteUrl: feed.siteUrl ?? src.siteUrl,
                      avatar: feed.avatar ?? src.avatar,
                    }
                  : src;
              }),
            }));
          }
        }
        setStatus({ pending: Math.max(0, status.pending - chunk.length) });
      }
      setStatus({ pending: 0, failed });
    } finally {
      running = null;
      const rerun = queuedRerun;
      queuedRerun = null;
      if (rerun) {
        refreshNews(rerun.force).catch(() => {});
      }
    }
  })();
  return running;
}

export async function findNewsSources(query: string): Promise<NewsSourceHit[]> {
  const res = await apiFetch(`/api/news/find?q=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error("Search failed. Try again in a moment.");
  return res.json();
}

/** Pull RSS/Atom feeds out of an OPML export (Feedly, NetNewsWire, Inoreader, etc.). */
export function parseOpml(text: string): NewsSource[] {
  const found = new Map<string, NewsSource>();
  const outlines = text.match(/<outline\b[^>]*>/gi) ?? [];
  for (const tag of outlines) {
    const xmlUrl = attr(tag, "xmlUrl");
    if (!xmlUrl || !/^https?:\/\//i.test(xmlUrl)) continue;
    const id = `rss:${xmlUrl}`;
    if (found.has(id)) continue;
    const title = decodeAttr(attr(tag, "title") || attr(tag, "text") || hostOf(xmlUrl));
    const htmlUrl = attr(tag, "htmlUrl");
    found.set(id, {
      id,
      kind: "rss",
      title,
      siteUrl: htmlUrl && /^https?:\/\//i.test(htmlUrl) ? htmlUrl : undefined,
    });
  }
  return [...found.values()];
}

function attr(tag: string, name: string): string {
  return tag.match(new RegExp(`${name}=["']([^"']+)["']`, "i"))?.[1]?.trim() ?? "";
}

function decodeAttr(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
