import type { VideoRating } from "./types";

const MAX_RATINGS = 2500;

export function normalizeRatingScore(score: unknown): number | null {
  const n = typeof score === "number" ? score : Number(score);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 1 || rounded > 10) return null;
  return rounded;
}

function sanitizeRating(raw: unknown, fallbackVideoId?: string): VideoRating | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const videoId = typeof r.videoId === "string" && r.videoId.trim() ? r.videoId.trim().slice(0, 64) : (fallbackVideoId ?? "").trim().slice(0, 64);
  if (!videoId) return null;
  const score = normalizeRatingScore(r.score);
  if (score === null) return null;
  const ratedAt = typeof r.ratedAt === "number" && Number.isFinite(r.ratedAt) && r.ratedAt > 0 ? Math.round(r.ratedAt) : Date.now();
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 220) : "";
  const channel = typeof r.channel === "string" ? r.channel.trim().slice(0, 120) : "";
  const channelId = typeof r.channelId === "string" ? r.channelId.trim().slice(0, 64) : "";
  const published = typeof r.published === "string" && r.published.trim() ? r.published.trim().slice(0, 64) : undefined;
  const seconds = typeof r.seconds === "number" && Number.isFinite(r.seconds) && r.seconds >= 0 ? Math.round(r.seconds) : null;
  const source = r.source === "discover" || r.source === "following" ? r.source : undefined;
  const note = typeof r.note === "string" && r.note.trim() ? r.note.trim().slice(0, 280) : undefined;
  const aiScore = normalizeRatingScore(r.aiScore) ?? undefined;
  const aiBrainrot = typeof r.aiBrainrot === "boolean" ? r.aiBrainrot : undefined;
  const aiCategory = typeof r.aiCategory === "string" && r.aiCategory.trim() ? r.aiCategory.trim().slice(0, 48) : undefined;
  const aiReason = typeof r.aiReason === "string" && r.aiReason.trim() ? r.aiReason.trim().slice(0, 180) : undefined;

  return {
    videoId,
    score,
    ratedAt,
    ...(note ? { note } : {}),
    title,
    channel,
    channelId,
    ...(published ? { published } : {}),
    seconds,
    ...(source ? { source } : {}),
    ...(aiScore !== undefined ? { aiScore } : {}),
    ...(aiBrainrot !== undefined ? { aiBrainrot } : {}),
    ...(aiCategory ? { aiCategory } : {}),
    ...(aiReason ? { aiReason } : {}),
  };
}

export function sanitizeRatingsMap(raw: unknown): Record<string, VideoRating> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: [string, VideoRating][] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const clean = sanitizeRating(value, key);
    if (clean) entries.push([clean.videoId, clean]);
  }
  if (entries.length > MAX_RATINGS) {
    entries.sort((a, b) => b[1].ratedAt - a[1].ratedAt);
    return Object.fromEntries(entries.slice(0, MAX_RATINGS));
  }
  return Object.fromEntries(entries);
}

