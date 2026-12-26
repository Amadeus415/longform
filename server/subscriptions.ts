import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ImportedChannel } from "../src/lib/types.ts";
import { isChannelId, rememberAvatar } from "./youtube.ts";

// Copies someone's YouTube subscriptions once, right after they approve read-only access. The Google token is used
// here and dropped: it is never stored or logged. The list waits in memory until the app collects it with a one-time code.

export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const PAGE_SIZE = 50;
const MAX_PAGES = 10; // 500 channels, the most one library can hold
const WAIT_MS = 10 * 60_000;
const MAX_WAITING = 1_000;

/** Who may collect a list: the signed-in user who asked (web), or the app holding the PKCE verifier (native). */
export type ImportOwner = { uid: string } | { challenge: string };
type Waiting = { owner: ImportOwner; channels: ImportedChannel[]; expires: number };
const waiting = new Map<string, Waiting>();

/** Every channel the token's account subscribes to, in YouTube's own order of relevance to that person. */
export async function fetchSubscriptions(accessToken: string): Promise<ImportedChannel[]> {
  const found = new Map<string, ImportedChannel>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ part: "snippet", mine: "true", order: "relevance", maxResults: String(PAGE_SIZE) });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await fetch(`https://www.googleapis.com/youtube/v3/subscriptions?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) break; // a Google account that has never used YouTube
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { errors?: { reason?: string }[] } } | null;
      throw new Error(`YouTube subscriptions returned ${res.status} (${body?.error?.errors?.[0]?.reason ?? "unknown"})`);
    }
    const data = (await res.json()) as {
      nextPageToken?: string;
      items?: { snippet?: { title?: string; resourceId?: { channelId?: string }; thumbnails?: { default?: { url?: string } } } }[];
    };
    for (const { snippet } of data.items ?? []) {
      const id = snippet?.resourceId?.channelId ?? "";
      if (!isChannelId(id)) continue;
      const thumbnail = snippet?.thumbnails?.default?.url;
      if (thumbnail) rememberAvatar(id, thumbnail);
      found.set(id, { id, title: (snippet?.title ?? "").slice(0, 120), ...(thumbnail ? { thumbnail } : {}) });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return [...found.values()];
}

/** Hold a list for its owner and return the one-time code that collects it. */
export function holdSubscriptions(owner: ImportOwner, channels: ImportedChannel[], now = Date.now()): string {
  for (const [code, entry] of waiting) if (entry.expires <= now || waiting.size >= MAX_WAITING) waiting.delete(code);
  const code = randomBytes(32).toString("base64url");
  waiting.set(code, { owner, channels, expires: now + WAIT_MS });
  return code;
}

/** Hand over a held list, once. Null when the code is wrong, used, expired, or belongs to someone else. */
export function collectSubscriptions(code: string, uid: string, verifier: string, now = Date.now()): ImportedChannel[] | null {
  const entry = waiting.get(code);
  waiting.delete(code);
  if (!entry || entry.expires <= now) return null;
  if ("uid" in entry.owner) return entry.owner.uid === uid ? entry.channels : null;
  const actual = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(entry.owner.challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? entry.channels : null;
}
