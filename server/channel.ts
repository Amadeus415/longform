import { createHash } from "node:crypto";
import { Parser } from "youtubei.js";
import type { ChannelPage, Video } from "../src/lib/types.ts";
import { cached } from "./cache.ts";
import { parseYoutubeNode } from "./discover.ts";
import { withYoutubeGate } from "./ratelimit.ts";
import { handleFrom, yt } from "./youtube.ts";

// A channel's whole back catalog, page by page. (Its RSS feed, used everywhere else, stops at the latest 15.)

const PAGE_TTL = 60 * 60_000;
export const MAX_CHANNEL_PAGE = 200; // 30 videos a page

type LoadedPage = { title: string; handle?: string; subscribers?: string; videos: Video[]; next: string | null };

/** Videos and the next-page token from one page of a channel's Videos tab. Skips what can't be played: members-only, live, upcoming. */
export function parseChannelItems(items: any[], channelId: string, channel: string, now = Date.now()): { videos: Video[]; next: string | null } {
  const videos: Video[] = [];
  let next: string | null = null;
  for (const item of items) {
    if (item?.type === "ContinuationItem") {
      next = item.endpoint?.payload?.token ?? null;
      continue;
    }
    const node = item?.content ?? item;
    const rows: any[] = node?.metadata?.metadata?.metadata_rows ?? [];
    if (rows.some((row) => row?.badges?.some((badge: any) => badge?.style === "BADGE_MEMBERS_ONLY"))) continue;
    const video = parseYoutubeNode(node, now);
    if (!video || video.seconds === null) continue; // live and upcoming videos have no length
    const { source: _source, ...rest } = video;
    videos.push({ ...rest, channelId, channel });
  }
  return { videos, next };
}

function loadFirstPage(channelId: string, userId?: string): Promise<LoadedPage> {
  return cached(
    `channel-page:${channelId}`,
    PAGE_TTL,
    () =>
      withYoutubeGate(async () => {
        const channel = await (await yt()).getChannel(channelId);
        const title = channel.metadata?.title ?? "";
        const tab: any = channel.has_videos ? await channel.getVideos() : null;
        return {
          title,
          handle: handleFrom(channel.metadata?.vanity_channel_url),
          subscribers: JSON.stringify(channel.header ?? {}).match(/"([^"]{1,20} subscribers)"/)?.[1],
          ...parseChannelItems(tab?.current_tab?.content?.contents ?? [], channelId, title),
        };
      }, userId ? { userId } : undefined),
    { namespace: "feeds" },
  );
}

function loadNextPage(channelId: string, title: string, token: string, userId?: string): Promise<LoadedPage> {
  // Keyed by token, so when the first page refreshes, the pages after it are re-read too and none of them leave a gap.
  const key = createHash("sha256").update(token).digest("base64url").slice(0, 22);
  return cached(
    `channel-page:${channelId}:${key}`,
    PAGE_TTL,
    () =>
      withYoutubeGate(async () => {
        const response = await (await yt()).actions.execute("/browse", { continuation: token });
        const parsed: any = Parser.parseResponse(response.data as any);
        const items = (parsed.on_response_received_actions ?? []).flatMap((action: any) => action?.contents ?? []);
        return { title, ...parseChannelItems(items, channelId, title) };
      }, userId ? { userId } : undefined),
    { namespace: "feeds" },
  );
}

/** One page (from 1) of everything a channel has published, newest first. Earlier pages come from the cache. */
export async function getChannelPage(channelId: string, page: number, userId?: string): Promise<ChannelPage> {
  const first = await loadFirstPage(channelId, userId);
  let current: LoadedPage = first;
  for (let n = 2; n <= page; n++) {
    if (!current.next) return { id: channelId, title: first.title, videos: [], more: false };
    current = await loadNextPage(channelId, first.title, current.next, userId);
  }
  return {
    id: channelId,
    title: first.title,
    ...(first.handle ? { handle: first.handle } : {}),
    ...(first.subscribers ? { subscribers: first.subscribers } : {}),
    videos: current.videos,
    more: Boolean(current.next) && page < MAX_CHANNEL_PAGE,
  };
}
