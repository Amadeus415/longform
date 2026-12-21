import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { cached, forget } from "./cache.ts";

// Listen mode streams a video's audio track through this server so the phone can play it in a plain
// <audio> element. Unlike a YouTube embed, an <audio> element keeps playing when the screen locks.
// Direct Video fallback uses the same single yt-dlp resolution to relay a 720p/360p H.264 MP4 video
// track whenever a channel disables YouTube embedding (errors 101 / 150 / 153).
//
// yt-dlp resolves all formats in one JSON dump (audio format 140: AAC in MP4, plus H.264 MP4 video
// tracks like 136/720p and 134/360p that every browser including iOS Safari decodes natively).
// Stream URLs only work from the server's own IP, so we relay the bytes and support HTTP Range
// requests, which Safari and iOS AVPlayer need to seek and to start playing at all.
//
// Two YouTube quirks this handles:
// - A fresh stream URL is not valid until a few seconds after it is issued ("available_at"), and
//   requesting it too early invalidates it for good. So we wait, exactly like yt-dlp does.
// - The URL rejects the HTTP Range header; the byte range has to go in a "range" query parameter.

const run = promisify(execFile);
const VIDEO_ID = /^[\w-]{11}$/;
// googlevideo throttles large range requests, so fetch upstream in chunks no bigger than this.
const CHUNK = 8 * 1024 * 1024;
const COOKIES_TMP = "/tmp/longform-yt-cookies.txt";
const MAX_ACTIVE_RELAYS = 80;

function ytdlpBin(): string {
  return process.env.YTDLP_PATH || "yt-dlp";
}

function maxYtdlpConcurrent(): number {
  const n = Number(process.env.YTDLP_MAX_CONCURRENT);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 4;
}

function maxYtdlpQueue(): number {
  const n = Number(process.env.YTDLP_MAX_QUEUE);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 16;
}

export class AudioBusyError extends Error {
  constructor(message = "Audio resolver busy; please retry shortly") {
    super(message);
    this.name = "AudioBusyError";
  }
}

type YtdlpWaiter = { wake: () => void; cancel: (err: Error) => void; timer: ReturnType<typeof setTimeout> };
let ytdlpInflight = 0;
const ytdlpWaiters: YtdlpWaiter[] = [];
let activeRelays = 0;

async function withYtdlpSlot<T>(fn: () => Promise<T>, waitMs = 15_000): Promise<T> {
  const max = maxYtdlpConcurrent();
  if (ytdlpInflight < max) {
    ytdlpInflight++;
  } else {
    if (ytdlpWaiters.length >= maxYtdlpQueue()) {
      throw new AudioBusyError();
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: YtdlpWaiter = {
        wake: () => {
          clearTimeout(waiter.timer);
          resolve();
        },
        cancel: (err) => {
          clearTimeout(waiter.timer);
          reject(err);
        },
        timer: setTimeout(() => {
          const idx = ytdlpWaiters.indexOf(waiter);
          if (idx !== -1) ytdlpWaiters.splice(idx, 1);
          reject(new AudioBusyError("Audio resolver wait timed out"));
        }, waitMs),
      };
      waiter.timer.unref?.();
      ytdlpWaiters.push(waiter);
    });
  }
  try {
    return await fn();
  } finally {
    if (ytdlpWaiters.length > 0 && ytdlpInflight <= maxYtdlpConcurrent()) {
      ytdlpWaiters.shift()?.wake();
    } else {
      ytdlpInflight = Math.max(0, ytdlpInflight - 1);
    }
  }
}

export function resetAudioLimitsForTests(): void {
  ytdlpInflight = 0;
  activeRelays = 0;
  while (ytdlpWaiters.length > 0) {
    const w = ytdlpWaiters.shift();
    if (w) {
      clearTimeout(w.timer);
      w.cancel(new AudioBusyError("Reset"));
    }
  }
}

type Stream = { url: string; size: number; type: string };
export type VideoStream = Stream & { height: number; hasAudio: boolean };
export type VideoQuality = "720" | "360";
type ResolvedMedia = {
  audio: Stream;
  video720: VideoStream | null;
  video360: VideoStream | null;
};

export type RawYtdlpFormat = {
  format_id?: string;
  url?: string;
  ext?: string;
  protocol?: string;
  vcodec?: string;
  acodec?: string;
  height?: number | null;
  fps?: number | null;
  tbr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  available_at?: number | null;
};

function streamSize(url: string, filesize?: number | null): number {
  const direct = Number(filesize ?? 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  try {
    const clen = Number(new URL(url).searchParams.get("clen") ?? 0);
    return Number.isFinite(clen) && clen > 0 ? clen : 0;
  } catch {
    return 0;
  }
}

/**
 * Pick the best direct HTTPS video stream at or below `maxHeight` from yt-dlp's `formats` array.
 * Prefers H.264 (avc1) in MP4 so every browser including iOS Safari decodes it in hardware, and
 * prefers <=30fps at the same height to halve bandwidth without sacrificing lecture slide clarity.
 */
export function pickVideoStream(formats: readonly RawYtdlpFormat[] | undefined, maxHeight: number): (VideoStream & { availableAt: number }) | null {
  if (!Array.isArray(formats) || formats.length === 0) return null;

  type Candidate = {
    url: string;
    size: number;
    type: string;
    height: number;
    fps: number;
    tbr: number;
    hasAudio: boolean;
    tier: number; // 0 = H.264 MP4, 1 = other MP4, 2 = WebM VP9/etc.
    availableAt: number;
  };

  const candidates: Candidate[] = [];
  for (const fmt of formats) {
    if (!fmt || typeof fmt.url !== "string" || !fmt.url.startsWith("https://")) continue;
    const proto = (fmt.protocol ?? "").toLowerCase();
    if (proto && proto !== "https") continue;
    if (/\.m3u8(?:$|\?)|\/manifest\//i.test(fmt.url)) continue;

    const vcodec = (fmt.vcodec ?? "").toLowerCase();
    if (!vcodec || vcodec === "none") continue;

    const ext = (fmt.ext ?? "").toLowerCase();
    if (ext !== "mp4" && ext !== "webm") continue;

    const size = streamSize(fmt.url, fmt.filesize);
    if (!size) continue;

    const height = Number(fmt.height ?? 0);
    const tier = ext === "mp4" && vcodec.startsWith("avc1") ? 0 : ext === "mp4" ? 1 : 2;
    const hasAudio = Boolean(fmt.acodec && fmt.acodec.toLowerCase() !== "none");
    candidates.push({
      url: fmt.url,
      size,
      type: ext === "webm" ? "video/webm" : "video/mp4",
      height: Number.isFinite(height) && height > 0 ? height : 0,
      fps: Number.isFinite(Number(fmt.fps)) ? Number(fmt.fps) : 30,
      tbr: Number.isFinite(Number(fmt.tbr)) ? Number(fmt.tbr) : Number.MAX_SAFE_INTEGER,
      hasAudio,
      tier,
      availableAt: Number(fmt.available_at ?? 0) || 0,
    });
  }

  if (candidates.length === 0) return null;

  const bestTier = Math.min(...candidates.map((c) => c.tier));
  const pool = candidates.filter((c) => c.tier === bestTier);
  const fitting = pool.filter((c) => c.height > 0 && c.height <= maxHeight);
  const chosenPool = fitting.length > 0 ? fitting : pool;

  chosenPool.sort((a, b) => {
    if (fitting.length > 0) {
      // Highest resolution up to maxHeight first.
      if (b.height !== a.height) return b.height - a.height;
    } else {
      // Only streams larger than maxHeight exist; pick the smallest one above it.
      const ah = a.height || Number.MAX_SAFE_INTEGER;
      const bh = b.height || Number.MAX_SAFE_INTEGER;
      if (ah !== bh) return ah - bh;
    }
    // Prefer <=35fps (e.g. 720p30 over 720p60) to halve egress with identical slide clarity.
    const aNormFps = a.fps <= 35 ? 0 : 1;
    const bNormFps = b.fps <= 35 ? 0 : 1;
    if (aNormFps !== bNormFps) return aNormFps - bNormFps;
    // Lower bitrate / filesize tie-breaker at the same height.
    if (a.tbr !== b.tbr) return a.tbr - b.tbr;
    return a.size - b.size;
  });

  const best = chosenPool[0];
  return {
    url: best.url,
    size: best.size,
    type: best.type,
    height: best.height,
    hasAudio: best.hasAudio,
    availableAt: best.availableAt,
  };
}

let cookiesPathMemo: string | null | undefined;
function cookiesPath(): string | null {
  if (cookiesPathMemo !== undefined) return cookiesPathMemo;
  const direct = process.env.YTDLP_COOKIES_PATH?.trim();
  if (direct) return (cookiesPathMemo = direct);
  const b64 = process.env.YTDLP_COOKIES_B64?.trim();
  if (b64) {
    try {
      const content = Buffer.from(b64, "base64");
      writeFileSync(COOKIES_TMP, content, { mode: 0o600 });
      return (cookiesPathMemo = COOKIES_TMP);
    } catch (error) {
      console.error(`[audio] Failed to decode YTDLP_COOKIES_B64: ${(error as Error).message}`);
    }
  }
  return (cookiesPathMemo = null);
}

function ytdlpArgs(id: string): string[] {
  const args = [
    "-f", "140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio",
    "--dump-json", "--skip-download", "--no-playlist", "--no-warnings",
    "--js-runtimes", "node",
  ];
  const cookies = cookiesPath();
  if (cookies) args.push("--cookies", cookies);
  const proxy = process.env.YTDLP_PROXY?.trim();
  if (proxy) args.push("--proxy", proxy);
  const extractor = process.env.YTDLP_EXTRACTOR_ARGS?.trim();
  if (extractor) args.push("--extractor-args", extractor);
  args.push(`https://www.youtube.com/watch?v=${id}`);
  return args;
}

function resolveMedia(id: string): Promise<ResolvedMedia> {
  return cached(`audio:${id}`, 4 * 60 * 60_000, async () => {
    const { stdout } = await withYtdlpSlot(() =>
      run(ytdlpBin(), ytdlpArgs(id), { maxBuffer: 16 * 1024 * 1024, timeout: 45_000 }),
    );
    const info = JSON.parse(stdout) as {
      url?: string;
      filesize?: number | null;
      ext?: string;
      available_at?: number | null;
      formats?: RawYtdlpFormat[];
    };
    const url = info.url;
    const size = url ? streamSize(url, info.filesize) : 0;
    if (!url || !size) throw new Error("No audio stream found");

    const v720 = pickVideoStream(info.formats, 720);
    const v360 = pickVideoStream(info.formats, 360);

    const availableAt = Math.max(
      Number(info.available_at ?? 0) || 0,
      v720?.availableAt ?? 0,
      v360?.availableAt ?? 0,
    );
    const wait = availableAt * 1000 - Date.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, Math.min(wait + 300, 10_000)));

    const types: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", webm: "audio/webm", mp3: "audio/mpeg", ogg: "audio/ogg" };
    const stripAvail = (v: (VideoStream & { availableAt: number }) | null): VideoStream | null =>
      v ? { url: v.url, size: v.size, type: v.type, height: v.height, hasAudio: v.hasAudio } : null;

    return {
      audio: { url, size, type: types[info.ext ?? ""] ?? "application/octet-stream" },
      video720: stripAvail(v720),
      video360: stripAvail(v360),
    };
  }, { namespace: "audio", staleOnError: false, negativeTtlMs: 15_000 });
}

/** Start resolving a stream ahead of time, skipping silently if the yt-dlp pool is already busy. */
export function warmAudio(id: string): void {
  if (!VIDEO_ID.test(id)) return;
  if (ytdlpInflight >= maxYtdlpConcurrent() && ytdlpWaiters.length >= Math.floor(maxYtdlpQueue() / 2)) return;
  resolveMedia(id).catch(() => {});
}

export async function audioResponse(request: Request, id: string): Promise<Response> {
  if (!VIDEO_ID.test(id)) return new Response("Bad video id", { status: 400 });
  if (activeRelays >= MAX_ACTIVE_RELAYS) {
    return new Response("Audio relay busy; try again shortly", { status: 503, headers: { "Retry-After": "5" } });
  }
  try {
    return await respond(request, id, (m) => m.audio);
  } catch (error) {
    if (error instanceof AudioBusyError) {
      return new Response("Audio resolver busy; try again shortly", { status: 503, headers: { "Retry-After": "5" } });
    }
    if (!request.signal.aborted) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      console.error(`[audio] ${id}: ${missing ? "yt-dlp is not installed (brew install yt-dlp)" : (error as Error).message.split("\n")[0]}`);
    }
    return new Response("Audio unavailable for this video", { status: 502 });
  }
}

export async function videoResponse(request: Request, id: string, quality: VideoQuality = "720"): Promise<Response> {
  if (!VIDEO_ID.test(id)) return new Response("Bad video id", { status: 400 });
  if (activeRelays >= MAX_ACTIVE_RELAYS) {
    return new Response("Video relay busy; try again shortly", { status: 503, headers: { "Retry-After": "5" } });
  }
  try {
    return await respond(request, id, (m) => {
      const picked = quality === "360" ? (m.video360 ?? m.video720) : (m.video720 ?? m.video360);
      if (!picked) throw new Error("No video stream found");
      return picked;
    }, (stream) => {
      const vs = stream as VideoStream;
      return {
        "X-Video-Height": String(vs.height || 0),
        "X-Video-Has-Audio": vs.hasAudio ? "1" : "0",
      };
    });
  } catch (error) {
    if (error instanceof AudioBusyError) {
      return new Response("Video resolver busy; try again shortly", { status: 503, headers: { "Retry-After": "5" } });
    }
    if (!request.signal.aborted) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      console.error(`[video-stream] ${id}: ${missing ? "yt-dlp is not installed (brew install yt-dlp)" : (error as Error).message.split("\n")[0]}`);
    }
    return new Response("Video unavailable for this video", { status: 502 });
  }
}

async function respond(
  request: Request,
  id: string,
  pick: (media: ResolvedMedia) => Stream,
  extraHeaders?: (stream: Stream) => Record<string, string>,
): Promise<Response> {
  let stream = pick(await resolveMedia(id));
  // A cached stream URL can expire. When YouTube says so, look it up again (once) and carry on.
  const refresh = async () => {
    forget(`audio:${id}`);
    stream = pick(await resolveMedia(id));
    return stream.url;
  };

  const range = parseRange(request.headers.get("range"), stream.size);
  if (range === "invalid") {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${stream.size}` } });
  }
  const [start, end] = range ?? [0, stream.size - 1];

  const headers = new Headers({
    "Content-Type": stream.type,
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    ...(extraHeaders ? extraHeaders(stream) : {}),
  });
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${stream.size}`);
  if (request.method === "HEAD") {
    return new Response(null, { status: range ? 206 : 200, headers });
  }

  // Fetch the first chunk before answering, so an expired URL never reaches the client as an error.
  let first = await fetchChunk(stream.url, start, Math.min(end, start + CHUNK - 1), request.signal);
  if (expired(first)) {
    await first.body?.cancel();
    first = await fetchChunk(await refresh(), start, Math.min(end, start + CHUNK - 1), request.signal);
  }
  if (!first.ok || !first.body) throw new Error(`Upstream returned ${first.status}`);

  return new Response(relay(first, stream.url, refresh, start, end, request.signal), { status: range ? 206 : 200, headers });
}

function expired(response: Response): boolean {
  return response.status === 403 || response.status === 410;
}

function parseRange(header: string | null, size: number): [number, number] | null | "invalid" {
  if (!header) return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return "invalid";
  let start: number;
  let end: number;
  if (!match[1]) {
    start = Math.max(0, size - Number(match[2])); // "bytes=-500" means the last 500 bytes
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  return start > end || start >= size ? "invalid" : [start, end];
}

function fetchChunk(url: string, start: number, end: number, signal: AbortSignal): Promise<Response> {
  const sep = url.includes("?") ? "&" : "?";
  return fetch(`${url}${sep}range=${start}-${end}`, { signal });
}

/** Stream bytes start..end to the client, fetching one upstream chunk at a time. */
function relay(
  first: Response,
  url: string,
  refresh: () => Promise<string>,
  start: number,
  end: number,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let reader = first.body!.getReader();
  let next = Math.min(end, start + CHUNK - 1) + 1;
  let released = false;
  activeRelays++;
  const release = () => {
    if (released) return;
    released = true;
    activeRelays = Math.max(0, activeRelays - 1);
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (value) return controller.enqueue(value);
          if (!done) continue;
          if (next > end) {
            release();
            return controller.close();
          }
          const chunkEnd = Math.min(end, next + CHUNK - 1);
          let response = await fetchChunk(url, next, chunkEnd, signal);
          if (expired(response)) {
            await response.body?.cancel();
            url = await refresh(); // a long episode can outlive its stream URL
            response = await fetchChunk(url, next, chunkEnd, signal);
          }
          if (!response.ok || !response.body) throw new Error(`Upstream returned ${response.status}`);
          reader = response.body.getReader();
          next = Math.min(end, next + CHUNK - 1) + 1;
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel() {
      release();
      reader.cancel().catch(() => {});
    },
  });
}
