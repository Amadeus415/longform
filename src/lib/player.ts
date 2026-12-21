import { useSyncExternalStore } from "react";
import { apiFetch, apiMediaUrl } from "./api";
import { activeChapterIndex } from "./chapters";
import { haptic } from "./native";
import { addListened, getState, resumePoint, saveProgress, updateSettings } from "./store";
import type { Chapter, Video } from "./types";

// One player for the whole app, living outside React so audio never stops when views change.
//
// Listen: a plain <audio> element fed by /api/audio/:id. It keeps playing with the screen locked
//         and shows up on the lock screen through the Media Session API.
// Watch:  the official YouTube embed. Switching Audio ↔ Video keeps the outgoing stream carrying
//         sound until the incoming stream is buffered & playing at the exact timestamp — zero gap,
//         zero overlap, and full iOS Safari autoplay compliance.

export type Mode = "listen" | "watch";
export type PlayerState = {
  video: Video | null;
  mode: Mode;
  expanded: boolean;
  playing: boolean;
  loading: boolean;
  /** True while smoothly handing off between Audio and Video. */
  switching: boolean;
  time: number;
  duration: number;
  error: string | null;
};

export const RATES = [1, 1.25, 1.5, 1.75, 2];

const INITIAL_STATE: PlayerState = {
  video: null,
  mode: "listen",
  expanded: false,
  playing: false,
  loading: false,
  switching: false,
  time: 0,
  duration: 0,
  error: null,
};

let ps: PlayerState = { ...INITIAL_STATE };
const listeners = new Set<() => void>();

function set(patch: Partial<PlayerState>) {
  let changed = false;
  for (const key of Object.keys(patch) as (keyof PlayerState)[]) {
    if (!Object.is(ps[key], patch[key])) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  ps = { ...ps, ...patch };
  listeners.forEach((l) => l());
}

export function usePlayer<T = PlayerState>(select: (s: PlayerState) => T = (s) => s as T): T {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => select(ps));
}

export function getPlayer(): PlayerState {
  return ps;
}

// ---------- seamless handoff state ----------

type Handoff = {
  id: number;
  to: Mode;
  wantPlay: boolean;
  targetTime: number;
  timer?: ReturnType<typeof setTimeout>;
};

let transitionId = 0;
let handoff: Handoff | null = null;
let wantWatchPlay = true;

function clearHandoff(): void {
  if (handoff?.timer) clearTimeout(handoff.timer);
  handoff = null;
}

function nextTransition(): number {
  clearHandoff();
  return ++transitionId;
}

function armWatchHandoffTimeout(id: number, timeoutMs = 5500): void {
  if (!handoff || handoff.id !== id || handoff.to !== "watch") return;
  if (handoff.timer) clearTimeout(handoff.timer);
  handoff.timer = setTimeout(() => {
    if (!handoff || handoff.id !== id) return;
    // Browser likely blocked async iframe autoplay; stop carrying audio cleanly and let the user tap Play on the cued frame.
    const live = audioPlayingCurrentVideo() ? audio.currentTime : handoff.targetTime;
    audio?.pause();
    if (audio) audio.muted = false;
    clearHandoff();
    if (embed && ps.mode === "watch") {
      try {
        embed.seekTo(live, true);
      } catch {}
    }
    set({ playing: false, loading: false, switching: false, time: live });
  }, timeoutMs);
}

/** Extend an active Audio → Video handoff while falling back from a blocked YouTube embed to direct video. */
export function extendWatchHandoff(timeoutMs = 14_000): void {
  if (handoff?.to === "watch") {
    armWatchHandoffTimeout(handoff.id, timeoutMs);
  }
}

/** Called when the active Watch player is ready on a frame but browser autoplay policy requires a user tap. */
export function embedAutoplayBlocked(): void {
  if (handoff?.to === "watch") {
    const live = audioPlayingCurrentVideo() ? audio.currentTime : handoff.targetTime;
    audio?.pause();
    if (audio) audio.muted = false;
    clearHandoff();
    if (ps.mode === "watch") {
      set({ playing: false, loading: false, switching: false, time: live });
    }
    return;
  }
  if (ps.mode === "watch") {
    set({ playing: false, loading: false, switching: false });
  }
}

// ---------- the YouTube embed registers itself here while Watch mode is active ----------

export type Embed = {
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  loadVideoById?(opts: { videoId: string; startSeconds?: number }): void;
  cueVideoById?(opts: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  setPlaybackRate(rate: number): void;
};

let embed: Embed | null = null;
let embedVideoId: string | null = null;
let embedPlayingAt = 0;

function safeEmbedTime(): number | null {
  if (!embed) return null;
  try {
    const t = embed.getCurrentTime?.();
    return typeof t === "number" && Number.isFinite(t) && t >= 0 ? t : null;
  } catch {
    return null;
  }
}

function safeEmbedDuration(): number | null {
  if (!embed) return null;
  try {
    const d = embed.getDuration?.();
    return typeof d === "number" && Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

export function attachEmbed(next: Embed | null, videoId?: string): void {
  embed = next;
  embedVideoId = next ? (videoId ?? ps.video?.id ?? null) : null;
}

export function getAttachedEmbedVideoId(): string | null {
  return embed ? embedVideoId : null;
}

export function shouldAutoplayWatch(): boolean {
  if (handoff?.to === "watch") return handoff.wantPlay;
  return wantWatchPlay;
}

/** Called by Watch when YT.Player fires onReady. Synchronizes live playback time and rate cleanly. */
export function embedReady(player: Embed, videoId: string): void {
  attachEmbed(player, videoId);
  try {
    player.setPlaybackRate?.(getState().settings.rate);
  } catch {}

  if (ps.video?.id !== videoId || ps.mode !== "watch") {
    try {
      player.pauseVideo?.();
    } catch {}
    return;
  }

  const duration = safeEmbedDuration();
  if (duration && Math.abs(duration - ps.duration) > 0.5) {
    set({ duration });
  }

  if (handoff?.to === "watch") {
    if (!handoff.wantPlay) {
      audio?.pause();
      if (audio) audio.muted = false;
      clearHandoff();
      set({ playing: false, loading: false, switching: false });
      return;
    }
    const live = audioPlayingCurrentVideo() ? audio.currentTime : handoff.targetTime;
    try {
      if (Math.abs(live - Math.floor(handoff.targetTime)) > 0.45) {
        player.seekTo(live, true);
      }
      player.playVideo();
    } catch {}
    armWatchHandoffTimeout(handoff.id);
    return;
  }

  if (wantWatchPlay) {
    try {
      player.playVideo();
    } catch {}
  } else {
    set({ loading: false, playing: false });
  }
}

/** Called by the embed on YouTube player state changes (1 playing, 2 paused, 3 buffering, 0 ended, 5 cued). */
export function embedStateChanged(state: number): void {
  const handingToWatch = handoff?.to === "watch";
  const handingToListen = handoff?.to === "listen";

  // Ignore stray events from a hidden background embed in Listen mode.
  if (ps.mode !== "watch" && !handingToWatch && !handingToListen) return;

  if (handingToListen) {
    // While handing off Video → Audio, the embed carries sound until audio is ready.
    if (state === 0) {
      clearHandoff();
      if (audio) audio.muted = false;
      set({ playing: false, loading: false, switching: false });
      persist();
    }
    return;
  }

  if (state === 1) {
    embedPlayingAt = Date.now();
    const duration = safeEmbedDuration();
    if (handingToWatch) {
      audio?.pause();
      if (audio) audio.muted = false;
      clearHandoff();
    }
    set({
      playing: true,
      loading: false,
      switching: false,
      error: null,
      ...(duration ? { duration } : {}),
    });
  } else if (state === 2) {
    if (handingToWatch) return; // Transient pause during initial seek/startup
    set({ playing: false, loading: false });
    persist();
  } else if (state === 0) {
    if (handingToWatch) {
      audio?.pause();
      if (audio) audio.muted = false;
      clearHandoff();
    }
    set({ playing: false, loading: false, switching: false });
    persist();
  } else if (state === 3) {
    if (!handingToWatch) set({ loading: true });
  } else if (state === 5) {
    if (handingToWatch && !handoff!.wantPlay) {
      clearHandoff();
      set({ playing: false, loading: false, switching: false });
    } else if (!wantWatchPlay) {
      set({ playing: false, loading: false });
    }
  }
}

/** Called by the embed when YouTube reports a playback or configuration error. */
export function embedFailed(): void {
  if (handoff?.to === "watch") {
    audio?.pause();
    if (audio) audio.muted = false;
    clearHandoff();
  }
  embed = null;
  embedVideoId = null;
  if (ps.mode === "watch") set({ playing: false, loading: false, switching: false });
}

export function embedTick(): void {
  if (!embed) return;
  const active = (ps.mode === "watch" && ps.playing && !handoff) || handoff?.to === "listen";
  if (!active) return;

  const time = safeEmbedTime();
  const duration = safeEmbedDuration();
  if (time === null) return;

  if (ps.playing) embedPlayingAt = Date.now();
  const nextDuration = duration ?? ps.duration;
  if (Math.abs(time - ps.time) >= 0.1 || Math.abs(nextDuration - ps.duration) >= 0.5) {
    set({ time, duration: nextDuration });
  }
  countListening();
  persistEvery();
}

// ---------- audio element ----------

type AudioLike = {
  src: string;
  preload: string;
  muted: boolean;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  currentTime: number;
  duration: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
};

let audio: AudioLike = typeof Audio !== "undefined" ? (new Audio() as unknown as AudioLike) : (null as unknown as AudioLike);
let pendingSeek: number | null = null;
const HAVE_METADATA = 1;
const HAVE_CURRENT_DATA = 2;

function audioPlayingCurrentVideo(): boolean {
  return Boolean(audio && ps.video && !audio.paused && audio.getAttribute("src") === audioSrc(ps.video.id));
}

function completeListenHandoff(): void {
  if (!handoff || handoff.to !== "listen") return;
  const liveEmbed = safeEmbedTime();
  try {
    embed?.pauseVideo();
  } catch {}
  if (
    liveEmbed !== null &&
    audio &&
    audio.readyState >= HAVE_CURRENT_DATA &&
    Math.abs(liveEmbed - audio.currentTime) > 0.5
  ) {
    try {
      audio.currentTime = liveEmbed;
    } catch {}
  }
  if (audio) {
    audio.muted = false;
    audio.playbackRate = getState().settings.rate;
  }
  clearHandoff();
  set({
    playing: true,
    loading: false,
    switching: false,
    error: null,
    ...(audio ? { time: audio.currentTime } : {}),
  });
}

function wireAudioElement(el: AudioLike): void {
  el.preload = "metadata";
  el.setAttribute("playsinline", "");

  const isAudioOwner = () => ps.mode === "listen" || handoff?.to === "watch";

  const onReadyPlay = () => {
    if (handoff?.to === "watch") return;
    if (ps.mode !== "listen") return;
    applyPendingSeek();
    if (pendingSeek !== null || el.seeking) return;
    if (handoff?.to === "listen") {
      completeListenHandoff();
      return;
    }
    el.muted = false;
    el.playbackRate = getState().settings.rate; // Safari resets rate when a new source loads
    set({ playing: true, loading: false, switching: false, error: null });
  };

  el.addEventListener("playing", onReadyPlay);
  el.addEventListener("seeked", () => {
    if (ps.mode !== "listen") return;
    applyPendingSeek();
    if (!el.paused && pendingSeek === null && !el.seeking) {
      if (handoff?.to === "listen") {
        completeListenHandoff();
      } else {
        el.muted = false;
        el.playbackRate = getState().settings.rate;
        set({ playing: true, loading: false, switching: false, error: null });
      }
    }
  });
  el.addEventListener("pause", () => {
    if (ps.mode !== "listen" || handoff) return;
    set({ playing: false, loading: false });
    persist();
  });
  el.addEventListener("waiting", () => {
    if (ps.mode === "listen" && !handoff) set({ loading: true });
  });
  el.addEventListener("loadedmetadata", () => {
    applyPendingSeek();
    if (Number.isFinite(el.duration) && el.duration > 0) set({ duration: el.duration });
  });
  el.addEventListener("canplay", () => {
    applyPendingSeek();
    if (ps.mode === "listen" && !el.paused && pendingSeek === null && !el.seeking && handoff?.to === "listen") {
      completeListenHandoff();
    }
  });
  el.addEventListener("timeupdate", () => {
    if (!isAudioOwner() || pendingSeek !== null || el.seeking) return;
    if (handoff?.to === "listen") return; // Embed still owns the visible clock until handoff completes
    const t = el.currentTime;
    if (Math.abs(t - ps.time) >= 0.08) set({ time: t });
    countListening();
    persistEvery();
    updatePosition();
  });
  el.addEventListener("ended", () => {
    if (!isAudioOwner()) return;
    if (handoff?.to === "watch") clearHandoff();
    set({ playing: false, loading: false, switching: false });
    persist();
  });
  el.addEventListener("error", () => {
    if (ps.mode !== "listen" || !el.getAttribute("src")) return;
    if (handoff?.to === "listen") {
      try {
        embed?.pauseVideo();
      } catch {}
      clearHandoff();
      el.muted = false;
    }
    set({
      playing: false,
      loading: false,
      switching: false,
      error: "Couldn’t load the audio for this video. Try Watch instead.",
    });
  });
}

if (audio) wireAudioElement(audio);

/** Safari can ignore a seek made before the stream is seekable, so keep trying until it sticks. */
function applyPendingSeek(): void {
  if (!audio || pendingSeek === null) return;
  if (audio.readyState < HAVE_METADATA) return;
  const target = pendingSeek;
  try {
    audio.currentTime = target;
  } catch {
    return;
  }
  if (Math.abs(audio.currentTime - target) < 2) pendingSeek = null;
}

function audioSrc(id: string): string {
  return apiMediaUrl(`/api/audio/${id}`);
}

function startAudio(video: Video, at: number, options?: { muted?: boolean }): void {
  if (!audio) return;
  const src = audioSrc(video.id);
  const muted = Boolean(options?.muted);
  audio.preload = "auto";
  audio.muted = muted;

  if (audio.getAttribute("src") !== src) {
    audio.src = src;
    pendingSeek = at > 0 ? at : null;
    if (!muted) set({ loading: true });
  } else if (audio.readyState < HAVE_METADATA) {
    pendingSeek = at > 0 ? at : null;
    if (!muted) set({ loading: true });
  } else if (Math.abs(audio.currentTime - at) > 0.4) {
    pendingSeek = at;
    try {
      audio.currentTime = at;
    } catch {}
    if (!muted) set({ loading: true });
  } else {
    pendingSeek = null;
  }

  const rate = getState().settings.rate;
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;

  // play() has to run synchronously inside the tap, before any await, or iOS refuses it.
  const myTransition = transitionId;
  audio.play().catch((error: DOMException) => {
    if (myTransition !== transitionId) return;
    if (error?.name === "AbortError") return;
    if (handoff?.to === "listen") {
      try {
        embed?.pauseVideo();
      } catch {}
      clearHandoff();
      audio.muted = false;
    }
    if (error?.name === "NotAllowedError") {
      set({ playing: false, loading: false, switching: false });
    }
  });
}

/**
 * Watch mode: warm the server stream AND unlock the <audio> element once inside the user's tap
 * with `preload="metadata"` (no wasted megabytes downloaded while watching), so iOS allows
 * lock-screen handoff and Video → Audio switching is nearly instant.
 */
function primeAudio(video: Video): void {
  warm(video.id);
  if (!audio || !getState().settings.continueOnLock) return;
  const src = audioSrc(video.id);
  if (audio.getAttribute("src") !== src) {
    audio.preload = "metadata";
    audio.src = src;
    pendingSeek = null;
  }
  audio.muted = true;
  audio.play().catch(() => {});
  audio.pause();
  audio.muted = false;
}

// ---------- on-demand chapter / section hydration ----------

const MAX_CHAPTER_CACHE = 120;
const chaptersCache = new Map<string, { chapters: Chapter[]; seconds: number | null }>();
const chaptersInflight = new Map<string, Promise<void>>();

function enrichVideoFromLocal(video: Video): Video {
  if (video.chapters && video.chapters.length > 0) return video;
  const cached = chaptersCache.get(video.id);
  if (cached?.chapters.length) {
    return { ...video, chapters: cached.chapters, seconds: video.seconds ?? cached.seconds };
  }
  if (video.channelId) {
    const fromFeed = getState().feeds[video.channelId]?.videos.find((v) => v.id === video.id);
    if (fromFeed?.chapters?.length) {
      return { ...video, chapters: fromFeed.chapters, seconds: video.seconds ?? fromFeed.seconds };
    }
  }
  return video;
}

function hydrateChapters(video: Video): void {
  if (video.chapters && video.chapters.length > 0) return;
  if (chaptersCache.has(video.id)) return;
  if (chaptersInflight.has(video.id)) return;
  if (typeof fetch === "undefined") return;

  const id = video.id;
  const task = apiFetch(`/api/video/${encodeURIComponent(id)}/chapters`)
    .then(async (res) => {
      if (!res.ok) return;
      const data = (await res.json()) as { chapters?: Chapter[]; seconds?: number | null };
      const chapters = Array.isArray(data.chapters) ? data.chapters : [];
      const seconds = typeof data.seconds === "number" && data.seconds > 0 ? data.seconds : null;
      chaptersCache.set(id, { chapters, seconds });
      if (chaptersCache.size > MAX_CHAPTER_CACHE) {
        const oldest = chaptersCache.keys().next().value;
        if (oldest !== undefined) chaptersCache.delete(oldest);
      }
      if (ps.video?.id === id && (chapters.length > 0 || (seconds && !ps.duration))) {
        set({
          video: {
            ...ps.video,
            ...(chapters.length > 0 ? { chapters } : {}),
            ...(seconds && !ps.video.seconds ? { seconds } : {}),
          },
          ...(seconds && !ps.duration ? { duration: seconds } : {}),
        });
      }
    })
    .catch(() => {})
    .finally(() => {
      chaptersInflight.delete(id);
    });

  chaptersInflight.set(id, task);
}

// ---------- public controls ----------

export function play(video: Video, options: { mode?: Mode; at?: number; expand?: boolean } = {}): void {
  if (ps.video && ps.video.id !== video.id) persist();
  nextTransition();
  const enriched = enrichVideoFromLocal(video);
  const mode = options.mode ?? getState().settings.mode;
  const sameVideo = ps.video?.id === enriched.id;
  const at = options.at ?? (sameVideo ? currentTime() : resumePoint(enriched.id));
  wantWatchPlay = true;

  set({
    video: enriched,
    mode,
    time: at,
    duration: enriched.seconds ?? (sameVideo ? ps.duration : 0),
    error: null,
    switching: false,
    expanded: options.expand ?? (mode === "watch" || ps.expanded),
  });
  setMetadata(enriched);
  hydrateChapters(enriched);

  if (mode === "listen") {
    try {
      embed?.pauseVideo();
    } catch {}
    startAudio(enriched, at);
  } else {
    audio?.pause();
    if (audio) audio.muted = false;
    primeAudio(enriched);
    set({ loading: true, playing: false });
    if (embed) {
      try {
        if (embedVideoId === enriched.id) {
          embed.setPlaybackRate(getState().settings.rate);
          embed.seekTo(at, true);
          embed.playVideo();
        } else if (embed.loadVideoById) {
          embedVideoId = enriched.id;
          embed.loadVideoById({ videoId: enriched.id, startSeconds: Math.floor(at) });
          embed.setPlaybackRate(getState().settings.rate);
        }
      } catch {}
    }
  }
}

export function setMode(mode: Mode, remember = true, options?: { autoplay?: boolean }): void {
  if (remember) updateSettings({ mode });
  if (!ps.video || ps.mode === mode) {
    if (ps.video && options?.autoplay && !ps.playing) resume();
    return set({ mode });
  }

  const at = currentTime();
  const wasPlaying = ps.playing || Boolean(options?.autoplay);
  const tid = nextTransition();

  if (mode === "listen") {
    if (wasPlaying) {
      const carryEmbed = Boolean(embed && embedVideoId === ps.video.id && ps.playing);
      handoff = { id: tid, to: "listen", wantPlay: true, targetTime: at };
      set({
        mode: "listen",
        time: at,
        loading: true,
        switching: carryEmbed,
        playing: carryEmbed,
        error: null,
      });
      startAudio(ps.video, at, { muted: carryEmbed });
    } else {
      try {
        embed?.pauseVideo();
      } catch {}
      if (audio) audio.muted = false;
      set({ mode: "listen", time: at, playing: false, loading: false, switching: false, error: null });
      warm(ps.video.id);
    }
  } else {
    wantWatchPlay = wasPlaying;
    const carryAudio = Boolean(wasPlaying && audioPlayingCurrentVideo());

    if (wasPlaying) {
      handoff = { id: tid, to: "watch", wantPlay: true, targetTime: at };
      set({
        mode: "watch",
        expanded: true,
        time: at,
        loading: true,
        switching: carryAudio,
        playing: carryAudio,
        error: null,
      });
      if (embed && embedVideoId === ps.video.id) {
        // Embed is already mounted and warm for this video — instant seek + play inside the tap!
        try {
          embed.setPlaybackRate(getState().settings.rate);
          embed.seekTo(at, true);
          embed.playVideo();
        } catch {}
        armWatchHandoffTimeout(tid);
      } else if (embed && embed.loadVideoById) {
        try {
          embedVideoId = ps.video.id;
          embed.loadVideoById({ videoId: ps.video.id, startSeconds: Math.floor(at) });
          embed.setPlaybackRate(getState().settings.rate);
        } catch {}
        armWatchHandoffTimeout(tid);
      }
    } else {
      audio?.pause();
      if (audio) audio.muted = false;
      handoff = { id: tid, to: "watch", wantPlay: false, targetTime: at };
      set({
        mode: "watch",
        expanded: true,
        time: at,
        playing: false,
        loading: false,
        switching: false,
        error: null,
      });
      if (embed && embedVideoId === ps.video.id) {
        try {
          embed.seekTo(at, true);
          embed.pauseVideo();
        } catch {}
        clearHandoff();
      }
    }
  }
}

/** Done with this one: it counts as finished (and leaves the feed if "Hide finished" is on). */
export function markFinished(): void {
  if (!ps.video) return;
  const d = ps.duration || ps.video.seconds || 0;
  if (d) saveProgress(ps.video, d, d);
  close();
}

export function toggle(): void {
  haptic("light");
  if (ps.playing) pause();
  else resume();
}

export function resume(): void {
  if (!ps.video) return;
  if (handoff) {
    handoff.wantPlay = true;
    return;
  }
  if (ps.mode === "watch") {
    wantWatchPlay = true;
    embed?.playVideo();
  } else {
    startAudio(ps.video, currentTime());
  }
}

export function pause(): void {
  if (handoff) {
    clearHandoff();
    audio?.pause();
    if (audio) audio.muted = false;
    try {
      embed?.pauseVideo();
    } catch {}
    set({ playing: false, loading: false, switching: false });
    persist();
    return;
  }
  if (ps.mode === "watch") {
    wantWatchPlay = false;
    embed?.pauseVideo();
  } else {
    audio?.pause();
  }
}

export function seek(seconds: number): void {
  const max = ps.duration > 0 ? ps.duration : seconds;
  const t = Math.max(0, Math.min(seconds, max));

  if (handoff) {
    handoff.targetTime = t;
    if (handoff.to === "watch") {
      if (audioPlayingCurrentVideo()) {
        try {
          audio.currentTime = t;
        } catch {}
      }
      if (embed && embedVideoId === ps.video?.id) {
        try {
          embed.seekTo(t, true);
        } catch {}
      }
    } else {
      pendingSeek = t;
      try {
        embed?.seekTo(t, true);
      } catch {}
      if (audio && audio.readyState >= HAVE_METADATA) {
        try {
          audio.currentTime = t;
        } catch {}
      }
    }
    set({ time: t });
    return;
  }

  if (ps.mode === "watch") {
    embed?.seekTo(t, true);
  } else if (audio) {
    if (pendingSeek !== null || audio.readyState < HAVE_METADATA) pendingSeek = t;
    else audio.currentTime = t;
  }
  set({ time: t });
}

export function skip(delta: number): void {
  seek(currentTime() + delta);
}

/** Jump to a chapter timestamp and ensure playback starts in whichever mode (Audio or Video) is active. */
export function jumpToChapter(seconds: number): void {
  haptic("light");
  if (!ps.video) return;
  seek(seconds);
  if (!ps.playing && !handoff) {
    if (ps.mode === "watch") {
      wantWatchPlay = true;
      embed?.playVideo();
    } else {
      startAudio(ps.video, seconds);
    }
  }
}

/** Step to the previous (-1) or next (+1) chapter. Stepping back >3s into a section restarts that section first. */
export function stepChapter(delta: -1 | 1): boolean {
  const chapters = ps.video?.chapters;
  if (!chapters?.length) return false;
  const now = currentTime();
  const idx = activeChapterIndex(chapters, now);
  if (delta === -1) {
    if (idx >= 0 && now - chapters[idx][0] > 3) {
      jumpToChapter(chapters[idx][0]);
      return true;
    }
    const prev = idx > 0 ? idx - 1 : 0;
    jumpToChapter(chapters[prev][0]);
    return true;
  }
  const next = idx + 1;
  if (next < chapters.length) {
    jumpToChapter(chapters[next][0]);
    return true;
  }
  return false;
}

export function setRate(rate: number): void {
  updateSettings({ rate });
  if (audio) {
    audio.defaultPlaybackRate = rate;
    audio.playbackRate = rate;
  }
  try {
    embed?.setPlaybackRate(rate);
  } catch {}
}

export function expand(): void {
  set({ expanded: true });
}

/**
 * Call synchronously inside a user tap/drag-end BEFORE the minimize animation begins.
 * If currently watching a playing video, this kicks off the Video → Audio handoff
 * inside the user gesture so iOS Safari allows playback and audio is already rolling
 * before the player sheet finishes sliding down.
 */
export function prepareMinimize(): void {
  if (ps.mode !== "watch" || !ps.video) return;
  const at = currentTime();
  const wasPlaying = ps.playing;
  const tid = nextTransition();
  if (wasPlaying) {
    const carryEmbed = Boolean(embed && embedVideoId === ps.video.id);
    handoff = { id: tid, to: "listen", wantPlay: true, targetTime: at };
    set({
      mode: "listen",
      time: at,
      loading: true,
      switching: carryEmbed,
      playing: carryEmbed,
      error: null,
    });
    startAudio(ps.video, at, { muted: carryEmbed });
  } else {
    try {
      embed?.pauseVideo();
    } catch {}
    if (audio) audio.muted = false;
    set({ mode: "listen", time: at, playing: false, loading: false, switching: false });
  }
}

/** Close the big player. A video keeps going as audio, so you can browse while you listen. */
export function minimize(): void {
  if (ps.mode === "watch" && ps.video) {
    prepareMinimize();
  }
  // If audio handoff is still waiting on the embed when the sheet unmounts, cleanly unmute audio now
  // so it plays directly once buffered and the unmounting iframe doesn't leave audio muted.
  if (handoff?.to === "listen" && audio) {
    try {
      embed?.pauseVideo();
    } catch {}
    audio.muted = false;
    clearHandoff();
    const ready = !audio.paused && pendingSeek === null && !audio.seeking && audio.readyState >= HAVE_CURRENT_DATA;
    set({ expanded: false, switching: false, playing: ready, loading: !ready });
    return;
  }
  set({ expanded: false });
}

export function close(): void {
  persist();
  nextTransition();
  if (audio) {
    audio.pause();
    audio.muted = false;
    audio.removeAttribute("src");
    audio.load();
  }
  pendingSeek = null;
  try {
    embed?.pauseVideo();
  } catch {}
  embed = null;
  embedVideoId = null;
  set({ ...INITIAL_STATE });
  if (typeof navigator !== "undefined" && "mediaSession" in navigator) navigator.mediaSession.metadata = null;
}

export function currentTime(): number {
  if (handoff?.to === "watch") {
    if (audioPlayingCurrentVideo()) return audio.currentTime || ps.time;
    return handoff.targetTime;
  }
  if (handoff?.to === "listen") {
    const t = safeEmbedTime();
    return t !== null ? t : handoff.targetTime;
  }
  if (ps.mode === "watch" && embed) {
    const t = safeEmbedTime();
    if (t !== null) return t;
    return ps.time;
  }
  if (pendingSeek !== null) return pendingSeek;
  if (ps.video && audio?.getAttribute("src") === audioSrc(ps.video.id)) return audio.currentTime || ps.time;
  return ps.time;
}

/** Put the last thing you played back in the mini-player (paused), the way music apps reopen. */
export function restore(video: Video, at: number, duration: number): void {
  if (ps.video) return;
  const enriched = enrichVideoFromLocal(video);
  set({ video: enriched, mode: "listen", time: at, duration, playing: false, loading: false, switching: false, expanded: false });
  setMetadata(enriched);
  hydrateChapters(enriched);
}

/** Ask the server to look up a video's audio stream now, so pressing play later is instant. */
export function warm(id: string): void {
  if (typeof fetch === "undefined") return;
  apiFetch(`/api/audio/${id}/warm`, { method: "POST" }).catch(() => {});
}

// ---------- test helpers ----------

export function __setAudioForTests(mock: AudioLike): void {
  audio = mock;
  wireAudioElement(mock);
}

export function __resetPlayerForTests(): void {
  clearHandoff();
  transitionId = 0;
  pendingSeek = null;
  wantWatchPlay = true;
  embed = null;
  embedVideoId = null;
  embedPlayingAt = 0;
  chaptersCache.clear();
  chaptersInflight.clear();
  ps = { ...INITIAL_STATE };
  listeners.forEach((l) => l());
}

// ---------- progress ----------

// Real time spent playing, flushed to the store in batches so the app doesn't re-render on every tick.
let tickAt = 0;
let unsaved = 0;
function countListening(): void {
  const now = Date.now();
  if (ps.playing && tickAt && now - tickAt < 3000) unsaved += (now - tickAt) / 1000;
  tickAt = now;
  if (unsaved >= 15 || (!ps.playing && unsaved > 0)) {
    addListened(unsaved);
    unsaved = 0;
  }
}

let lastSaved = 0;
function persist(): void {
  countListening();
  if (!ps.video) return;
  const t = currentTime();
  const d = ps.duration || ps.video.seconds || 0;
  if (t > 1) saveProgress(ps.video, t, d);
  lastSaved = Date.now();
}

function persistEvery(): void {
  if (Date.now() - lastSaved > 30_000) persist();
}

// ---------- lock screen, background ----------

let positionAt = 0;
function updatePosition(): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || Date.now() - positionAt < 1000) return;
  positionAt = Date.now();
  const duration = ps.duration;
  if (!duration || !Number.isFinite(duration)) return;
  try {
    navigator.mediaSession.setPositionState({ duration, playbackRate: audio?.playbackRate || 1, position: Math.min(ps.time, duration) });
  } catch {}
}

function setMetadata(video: Video): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: video.title,
    artist: video.channel,
    album: "Longform",
    artwork: [{ src: `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`, sizes: "480x360", type: "image/jpeg" }],
  });
}

if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
  const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
    ["play", () => resume()],
    ["pause", () => pause()],
    ["seekbackward", (d) => skip(-(d.seekOffset || 15))],
    ["seekforward", (d) => skip(d.seekOffset || 30)],
    ["seekto", (d) => d.seekTime !== undefined && seek(d.seekTime)],
  ];
  for (const [action, handler] of actions) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {}
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    persist();
    // Locked the phone mid-video: keep going as audio from the same second.
    const watching = ps.mode === "watch" && ps.video && embed;
    let wasPlaying = false;
    try {
      wasPlaying = Boolean(embed && (embed.getPlayerState() === 1 || Date.now() - embedPlayingAt < 2000));
    } catch {}
    if (watching && wasPlaying && getState().settings.continueOnLock) {
      const at = currentTime();
      nextTransition();
      try {
        embed!.pauseVideo();
      } catch {}
      set({ mode: "listen", time: at, switching: false });
      startAudio(ps.video!, at);
    }
  });
  if (typeof window !== "undefined") window.addEventListener("pagehide", persist);
}
