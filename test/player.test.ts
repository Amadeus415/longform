import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetPlayerForTests,
  __setAudioForTests,
  embedAutoplayBlocked,
  embedReady,
  embedStateChanged,
  embedTick,
  extendWatchHandoff,
  getPlayer,
  jumpToChapter,
  minimize,
  play,
  prepareMinimize,
  setMode,
  stepChapter,
  type Embed,
} from "../src/lib/player";
import type { Video } from "../src/lib/types";

class FakeAudio {
  src = "";
  preload = "metadata";
  muted = false;
  paused = true;
  seeking = false;
  readyState = 4;
  currentTime = 0;
  duration = 1800;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  playCalls = 0;
  pauseCalls = 0;
  private attrs = new Map<string, string>();
  private handlers = new Map<string, Set<() => void>>();

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
    if (name === "src") this.src = value;
  }
  getAttribute(name: string): string | null {
    if (name === "src") return this.src || null;
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === "src") this.src = "";
  }
  addEventListener(type: string, fn: () => void) {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(fn);
  }
  emit(type: string) {
    this.handlers.get(type)?.forEach((fn) => fn());
  }
  play(): Promise<void> {
    this.playCalls++;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls++;
    this.paused = true;
  }
  load() {}
}

function createFakeEmbed(initialTime = 0): Embed & {
  time: number;
  state: number;
  rate: number;
  playCalls: number;
  pauseCalls: number;
  seekCalls: number[];
} {
  const e = {
    time: initialTime,
    state: -1,
    rate: 1,
    playCalls: 0,
    pauseCalls: 0,
    seekCalls: [] as number[],
    getCurrentTime() {
      return e.time;
    },
    getDuration() {
      return 1800;
    },
    getPlayerState() {
      return e.state;
    },
    seekTo(sec: number) {
      e.seekCalls.push(sec);
      e.time = sec;
    },
    playVideo() {
      e.playCalls++;
      e.state = 1;
    },
    pauseVideo() {
      e.pauseCalls++;
      e.state = 2;
    },
    setPlaybackRate(rate: number) {
      e.rate = rate;
    },
  };
  return e;
}

const SAMPLE_VIDEO: Video = {
  id: "dQw4w9WgXcQ",
  title: "Deep Dive Into Systems Engineering",
  channelId: "UC1234567890123456789012",
  channel: "Systems Lab",
  published: "2026-12-01T00:00:00.000Z",
  seconds: 1800,
  chapters: [
    [0, "Introduction"],
    [300, "Memory Hierarchy"],
    [900, "Concurrency"],
    [1500, "Summary"],
  ],
};

describe("seamless audio ↔ video player handoff", () => {
  let audio: FakeAudio;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    __resetPlayerForTests();
    audio = new FakeAudio();
    __setAudioForTests(audio);
  });

  it("keeps audio playing during Audio → Video handoff and pauses audio only when YouTube begins playing", () => {
    play(SAMPLE_VIDEO, { mode: "listen", at: 120, expand: true });
    audio.currentTime = 120;
    audio.emit("playing");

    expect(getPlayer().playing).toBe(true);
    expect(audio.paused).toBe(false);

    // Switch to Video while Audio is playing
    setMode("watch", false);
    expect(getPlayer().mode).toBe("watch");
    expect(getPlayer().switching).toBe(true);
    // Audio keeps carrying sound while iframe boots — no silence gap!
    expect(audio.paused).toBe(false);

    // Audio advances 1.6s while iframe boots
    audio.currentTime = 121.6;
    audio.emit("timeupdate");
    expect(getPlayer().time).toBeCloseTo(121.6);

    // YouTube iframe finishes booting & calls embedReady
    const embed = createFakeEmbed(120);
    embedReady(embed, SAMPLE_VIDEO.id);
    // Synced to live audio position (121.6), not stale 120!
    expect(embed.seekCalls[embed.seekCalls.length - 1]).toBeCloseTo(121.6);
    expect(embed.playCalls).toBe(1);
    // Audio still hasn't cut out until YouTube actually enters PLAYING (1)
    expect(audio.paused).toBe(false);

    // YouTube hits state 1 (PLAYING) -> audio pauses immediately (zero double-audio, zero gap!)
    embedStateChanged(1);
    expect(audio.paused).toBe(true);
    expect(getPlayer().switching).toBe(false);
    expect(getPlayer().playing).toBe(true);
    expect(getPlayer().loading).toBe(false);
  });

  it("keeps YouTube playing muted-audio during Video → Audio handoff and cuts over cleanly with zero overlap", () => {
    play(SAMPLE_VIDEO, { mode: "watch", at: 400, expand: true });
    const embed = createFakeEmbed(400);
    embedReady(embed, SAMPLE_VIDEO.id);
    embedStateChanged(1);
    expect(getPlayer().playing).toBe(true);

    // Switch to Audio while Video is playing
    embed.time = 415.2;
    setMode("listen", false);
    expect(getPlayer().mode).toBe("listen");
    expect(getPlayer().switching).toBe(true);
    // Audio starts synchronously muted inside the tap so iOS allows it without double-audio!
    expect(audio.playCalls).toBeGreaterThan(0);
    expect(audio.muted).toBe(true);
    expect(embed.pauseCalls).toBe(0); // Embed keeps carrying sound while audio seeks/buffers

    // Embed advances 1.1s while audio buffers
    embed.time = 416.3;
    embedTick();
    expect(getPlayer().time).toBeCloseTo(416.3);

    // Audio finishes seeking & fires playing -> pauses embed, snaps to live embed time, unmutes audio!
    audio.currentTime = 415.2;
    audio.emit("playing");
    expect(embed.pauseCalls).toBe(1);
    expect(audio.muted).toBe(false);
    expect(audio.currentTime).toBeCloseTo(416.3);
    expect(getPlayer().switching).toBe(false);
    expect(getPlayer().playing).toBe(true);
  });

  it("preserves paused state when toggling modes while paused", () => {
    play(SAMPLE_VIDEO, { mode: "listen", at: 200, expand: true });
    audio.pause();
    audio.emit("pause");
    expect(getPlayer().playing).toBe(false);

    setMode("watch", false);
    expect(getPlayer().mode).toBe("watch");
    expect(getPlayer().playing).toBe(false);
    expect(getPlayer().switching).toBe(false);

    const embed = createFakeEmbed(200);
    embedReady(embed, SAMPLE_VIDEO.id);
    expect(embed.playCalls).toBe(0);
    expect(getPlayer().playing).toBe(false);

    setMode("listen", false);
    expect(getPlayer().mode).toBe("listen");
    expect(getPlayer().playing).toBe(false);
  });

  it("starts audio synchronously on prepareMinimize() and hands off cleanly when minimize() completes", () => {
    play(SAMPLE_VIDEO, { mode: "watch", at: 500, expand: true });
    const embed = createFakeEmbed(500);
    embedReady(embed, SAMPLE_VIDEO.id);
    embedStateChanged(1);

    const playsBefore = audio.playCalls;
    prepareMinimize();
    expect(audio.playCalls).toBe(playsBefore + 1);
    expect(getPlayer().mode).toBe("listen");
    expect(getPlayer().expanded).toBe(true); // Still animating down

    // Even if audio hadn't fired playing yet when the 220ms animation completes:
    minimize();
    expect(getPlayer().expanded).toBe(false);
    expect(audio.muted).toBe(false);
    expect(embed.pauseCalls).toBe(1);
  });

  it("jumps and steps across chapters cleanly in both Audio and Video modes", () => {
    play(SAMPLE_VIDEO, { mode: "watch", at: 10, expand: true });
    const embed = createFakeEmbed(10);
    embedReady(embed, SAMPLE_VIDEO.id);
    embedStateChanged(2); // paused
    expect(getPlayer().playing).toBe(false);

    // Jumping to a chapter while paused in Watch mode seeks AND starts playing!
    jumpToChapter(300);
    expect(embed.time).toBe(300);
    expect(embed.playCalls).toBeGreaterThan(0);

    // Next chapter steps from 300 -> 900
    expect(stepChapter(1)).toBe(true);
    expect(embed.time).toBe(900);

    // Stepping back when >3s into a section restarts that section first
    embed.time = 915;
    expect(stepChapter(-1)).toBe(true);
    expect(embed.time).toBe(900);

    // Stepping back within first 3s jumps to the previous section (300)
    embed.time = 901;
    expect(stepChapter(-1)).toBe(true);
    expect(embed.time).toBe(300);
  });

  it("stops embed cleanly and surfaces error if audio fails mid-handoff", () => {
    play(SAMPLE_VIDEO, { mode: "watch", at: 100, expand: true });
    const embed = createFakeEmbed(100);
    embedReady(embed, SAMPLE_VIDEO.id);
    embedStateChanged(1);

    setMode("listen", false);
    expect(getPlayer().switching).toBe(true);

    audio.emit("error");
    expect(embed.pauseCalls).toBe(1);
    expect(audio.muted).toBe(false);
    expect(getPlayer().switching).toBe(false);
    expect(getPlayer().playing).toBe(false);
    expect(getPlayer().error).toContain("Couldn’t load the audio");
  });

  it("keeps Audio → Video handoff alive when falling back to DirectVideo and settles cleanly if autoplay is blocked", () => {
    vi.useFakeTimers();
    try {
      play(SAMPLE_VIDEO, { mode: "listen", at: 90, expand: true });
      audio.currentTime = 90;
      audio.emit("playing");

      setMode("watch", false);
      expect(getPlayer().switching).toBe(true);
      expect(audio.paused).toBe(false);

      // YouTube embed failed with 150 -> Watch extends handoff while DirectVideo boots.
      extendWatchHandoff(14_000);
      vi.advanceTimersByTime(6_000);
      // Audio should STILL be carrying sound smoothly past the default 5.5s timeout!
      expect(audio.paused).toBe(false);
      expect(getPlayer().switching).toBe(true);

      // If browser blocks async unmuted autoplay, embedAutoplayBlocked() settles cleanly on the video frame.
      audio.currentTime = 96;
      embedAutoplayBlocked();
      expect(audio.paused).toBe(true);
      expect(getPlayer().switching).toBe(false);
      expect(getPlayer().playing).toBe(false);
      expect(getPlayer().time).toBeCloseTo(96);
    } finally {
      vi.useRealTimers();
    }
  });
});
