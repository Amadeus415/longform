import { describe, expect, it } from "vitest";
import { buildJudgePrompt } from "../server/judge";
import { buildTasteProfile, computePersonalScore } from "../src/lib/personalize";
import { normalizeRatingScore, sanitizeRatingsMap } from "../src/lib/ratings";
import type { LlmJudgment, VideoRating } from "../src/lib/types";

function mkRating(overrides: Partial<VideoRating> & { videoId: string; score: number }): VideoRating {
  return {
    ratedAt: 1700000000000,
    title: `Video ${overrides.videoId}`,
    channel: "Science Channel",
    channelId: "UC1111111111111111111111",
    seconds: 1800,
    source: "following",
    ...overrides,
  };
}

describe("ratings", () => {
  it("validates 1-10 integer scores and drops invalid entries", () => {
    expect(normalizeRatingScore(1)).toBe(1);
    expect(normalizeRatingScore(10)).toBe(10);
    expect(normalizeRatingScore(7.6)).toBe(8);
    expect(normalizeRatingScore(0)).toBeNull();
    expect(normalizeRatingScore(11)).toBeNull();
    expect(normalizeRatingScore("abc")).toBeNull();

    const clean = sanitizeRatingsMap({
      v1: { videoId: "v1", score: 9, ratedAt: 1000, title: "Good", channel: "Ch", channelId: "UC1", seconds: 900 },
      v2: { videoId: "v2", score: 0, ratedAt: 1000, title: "Bad", channel: "Ch", channelId: "UC1", seconds: 900 },
      v3: null,
    });
    expect(Object.keys(clean)).toEqual(["v1"]);
    expect(clean.v1.score).toBe(9);
  });

  it("keeps canonical judge prompt user-independent while applying ratings deterministically on-device", () => {
    const ratings: Record<string, VideoRating> = {
      fav1: mkRating({ videoId: "fav1", score: 10, aiScore: 8, aiCategory: "Science", channel: "3B1B", channelId: "UC3B1B", title: "Linear Algebra", ratedAt: 3000 }),
      fav2: mkRating({ videoId: "fav2", score: 9, aiScore: 8, aiCategory: "Science", channel: "3B1B", channelId: "UC3B1B", title: "Calculus", ratedAt: 3500 }),
      miss1: mkRating({ videoId: "miss1", score: 2, aiScore: 7, aiCategory: "Drama", channel: "Slop", channelId: "UCSLOP", title: "AI Hype Clickbait", note: "Pure hype", ratedAt: 4000 }),
      miss2: mkRating({ videoId: "miss2", score: 2, aiScore: 7, aiCategory: "Drama", channel: "Slop", channelId: "UCSLOP", title: "More Drama", ratedAt: 4500 }),
    };

    // Canonical server prompt wraps video metadata as untrusted data and uses fixed anchors (no cross-user leak).
    const prompt = buildJudgePrompt(
      [{ id: "cand0000001", title: "New Video", channel: "Creator", seconds: 1200 }],
      "Keep educational videos",
    );
    expect(prompt).toContain("<UNTRUSTED_VIDEO_DATA>");
    expect(prompt).toContain("Calibration anchors");

    // On-device personalization boosts favorite channel/category and penalizes low-rated channel/category immediately.
    const profile = buildTasteProfile(ratings);
    const baseJudgment: LlmJudgment = {
      videoId: "cand0000001",
      rubricHash: "canonical:v2",
      score: 7,
      brainrot: false,
      category: "Science",
      reason: "Good explainer",
      model: "gemini-2.5-flash-lite",
      judgedAt: Date.now(),
    };
    const favScore = computePersonalScore(
      { id: "cand0000001", title: "Eigenvectors", channel: "3B1B", channelId: "UC3B1B" },
      baseJudgment,
      profile,
    );
    const slopScore = computePersonalScore(
      { id: "cand0000002", title: "Hot take", channel: "Slop", channelId: "UCSLOP" },
      { ...baseJudgment, videoId: "cand0000002", category: "Drama" },
      profile,
    );
    expect(favScore.effectiveScore).toBeGreaterThan(slopScore.effectiveScore);
    expect(favScore.breakdown.length).toBeGreaterThan(0);
  });

});
