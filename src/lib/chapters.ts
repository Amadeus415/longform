import type { Chapter } from "./types";

const CORE_STAMP = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
const STAMP = String.raw`[(\[]?(${CORE_STAMP})[)\]]?`;
const RANGE_END = String.raw`(?:\s*(?:[-–—−~]|to)\s*[(\[]?${CORE_STAMP}[)\]]?)?`;
// Each alternative must match exactly one way: a repeat inside this repeat hangs on a line like "--------------------".
const PREFIX = String.raw`^(?:[\s•·▪▸►▶➤→\-*]|\d+[.)]\s)*`;
const SEPARATOR = String.raw`(?:\*{2})?\s*(?:->|=>|[-–—−:|•·→])?\s*`;

// "0:00 Intro", "1. (0:00 - 2:15) Intro", "- **12:30** Scaling laws"
const STAMP_FIRST = new RegExp(`${PREFIX}${STAMP}${RANGE_END}${SEPARATOR}(.+)$`);
// "Intro - 0:00", "Intro (0:00 - 2:15)"
const STAMP_LAST = new RegExp(`^(.+?)${SEPARATOR}${STAMP}${RANGE_END}$`);

export function toSeconds(stamp: string): number {
  const parts = stamp.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return Number.NaN;
  if (parts.length === 2) {
    const [m, s] = parts;
    if (s >= 60) return Number.NaN;
    return m * 60 + s;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    if (m >= 60 || s >= 60) return Number.NaN;
    return h * 3600 + m * 60 + s;
  }
  return Number.NaN;
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/^\*{1,2}|\*{1,2}$/g, "")
    .replace(/^[\s\-–—−:|•·▸►▶→]+|[\s\-–—−:|•·]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Clean, deduplicate, and validate an ordered list of chapters.
 */
export function normalizeChapters(raw: Chapter[], maxDuration?: number): Chapter[] {
  const out: Chapter[] = [];
  for (const [sec, rawTitle] of raw) {
    if (!Number.isFinite(sec) || sec < 0) continue;
    const t = Math.floor(sec);
    if (maxDuration && maxDuration > 0 && t >= maxDuration) continue;
    const title = cleanTitle(rawTitle);
    if (!title) continue;
    if (out.length && t <= out[out.length - 1][0]) continue;
    out.push([t, title.slice(0, 120)]);
  }
  return out;
}

/**
 * Parse YouTube-style chapters ("00:00 Intro", "0:00 - 2:15 Intro", "1. 0:00 Intro", "Intro - 1:02:03")
 * out of a video description. Same rule as YouTube: at least three timestamps in ascending order.
 */
export function parseChapters(description: string): Chapter[] {
  if (!description) return [];
  const chapters: Chapter[] = [];
  for (const raw of description.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim(); // long runs of spaces make the patterns above slow
    if (!line) continue;
    let stamp: string | undefined;
    let title: string | undefined;
    const first = line.match(STAMP_FIRST);
    const last = first ? null : line.match(STAMP_LAST);
    if (first) [, stamp, title] = first;
    else if (last) [, title, stamp] = last;
    if (!stamp || !title) continue;
    const seconds = toSeconds(stamp);
    if (!Number.isFinite(seconds)) continue;
    const cleaned = cleanTitle(title);
    if (!cleaned || (chapters.length && seconds <= chapters[chapters.length - 1][0])) continue;
    chapters.push([seconds, cleaned.slice(0, 120)]);
  }
  return chapters.length >= 3 ? chapters : [];
}

/** Return the index of the active chapter at `time`, or -1 if none/before the first chapter. */
export function activeChapterIndex(chapters: readonly Chapter[], time: number): number {
  if (!chapters.length) return -1;
  const target = time + 0.5;
  if (target < chapters[0][0]) return -1;
  let lo = 0;
  let hi = chapters.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (chapters[mid][0] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Duration in seconds of chapter `index`, given total video `duration`. */
export function chapterDuration(chapters: readonly Chapter[], index: number, duration: number): number {
  if (index < 0 || index >= chapters.length) return 0;
  const start = chapters[index][0];
  const end = index + 1 < chapters.length ? chapters[index + 1][0] : Math.max(duration, start);
  return Math.max(0, end - start);
}

/** Progress (0..1) through chapter `index` at playback `time`. */
export function chapterProgress(chapters: readonly Chapter[], index: number, time: number, duration: number): number {
  const len = chapterDuration(chapters, index, duration);
  if (len <= 0) return 0;
  const start = chapters[index][0];
  return Math.max(0, Math.min(1, (time - start) / len));
}

/** Concise duration label for a video section: "45s", "4m", "1h 5m". */
export function formatSectionSpan(seconds: number): string {
  if (!(seconds > 0) || !Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}
