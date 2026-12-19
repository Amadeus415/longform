import { describe, expect, it } from "vitest";
import { app } from "../server/app";
import { parseChannelItems } from "../server/channel";

const CHANNEL = "UC6t1O76G0jYXOAoYCm153dA";
const NOW = Date.parse("2026-12-18T12:00:00Z");

const item = (id: string, title: string, seconds: number | null, rows: string[][], badge?: string) => ({
  type: "RichItem",
  content: {
    type: "LockupView",
    content_type: "VIDEO",
    content_id: id,
    duration: seconds === null ? undefined : { seconds },
    metadata: {
      title: { text: title },
      metadata: {
        metadata_rows: rows.map((parts) => ({
          metadata_parts: parts.map((text) => ({ text: { text } })),
          badges: badge ? [{ style: badge }] : [],
        })),
      },
    },
  },
});

describe("a channel's full catalog", () => {
  it("reads episodes and the next-page token, and skips what can't be played", () => {
    const { videos, next } = parseChannelItems(
      [
        item("aaaaaaaaaaa", "A normal episode", 4555, [["25K views", "3 days ago"]]),
        item("bbbbbbbbbbb", "A collaboration", 1729, [["Lenny's Podcast and Stripe"], ["44K views", "2 months ago"]]),
        item("ccccccccccc", "For members", 3618, [["1 day ago"]], "BADGE_MEMBERS_ONLY"),
        item("ddddddddddd", "Live right now", null, [["1.2K watching"]]),
        { type: "ContinuationItem", endpoint: { payload: { token: "next-token" } } },
      ],
      CHANNEL,
      "Lenny's Podcast",
      NOW,
    );
    expect(videos.map((v) => v.id)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
    expect(videos[0].published).toBe("2026-12-15T12:00:00.000Z");
    // Always the channel you opened, never view counts or collaborators; and never badged as a Discover pick.
    for (const v of videos) expect(v).toMatchObject({ channelId: CHANNEL, channel: "Lenny's Podcast" });
    expect(videos[0]).not.toHaveProperty("source");
    expect(next).toBe("next-token");
  });

  it("has no next page on the last one", () => {
    expect(parseChannelItems([], CHANNEL, "x")).toEqual({ videos: [], next: null });
  });

  it("rejects bad channel IDs and page numbers before asking YouTube", async () => {
    expect((await app.request("/api/channel/nope/videos")).status).toBe(400);
    for (const page of ["0", "1.5", "abc", "9999"]) {
      expect((await app.request(`/api/channel/${CHANNEL}/videos?page=${page}`)).status).toBe(400);
    }
  });
});
