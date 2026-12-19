import { useEffect, useRef, useState } from "react";
import { clock, lookupJudgment } from "../lib/filter";
import { openChannel } from "../lib/nav";
import { openExternalUrl, syncStatusBar } from "../lib/native";
import {
  RATES, attachEmbed, close as stop, embedFailed, embedStateChanged, embedTick, expand, getPlayer, minimize, play, seek, setMode, setRate, skip, toggle,
  usePlayer,
} from "../lib/player";
import { currentRules, getState, useStore } from "../lib/store";
import type { Video } from "../lib/types";
import { finish } from "./actions";
import { InlineRatingBar, openRatingSheet } from "./Rating";
import { Avatar, Frame, Icon, Segmented, ago, showActions } from "./ui";

export function MiniPlayer() {
  const p = usePlayer();
  const visible = !!p.video;
  useEffect(() => {
    document.documentElement.classList.toggle("has-mini", visible);
  }, [visible]);
  if (!p.video || p.expanded) return null;
  const pct = p.duration ? (p.time / p.duration) * 100 : 0;
  return (
    <div className="mini glass" role="region" aria-label="Now playing">
      <img className="mini-glow" src={`https://i.ytimg.com/vi/${p.video.id}/mq2.jpg`} alt="" aria-hidden="true" />
      <div className="mini-body">
        <button className="mini-open" onClick={expand} aria-label="Open player">
          <span className="media"><Frame id={p.video.id} size="small" /></span>
          <span style={{ minWidth: 0 }}>
            <div className="t">{p.video.title}</div>
            <div className="s">{p.error ? "Audio unavailable · Tap to watch" : p.video.channel}</div>
          </span>
        </button>
        <button className="icon-btn" onClick={toggle} aria-label={p.playing ? "Pause" : "Play"}>
          {p.loading && !p.playing ? <span className="spinner" style={{ width: 22, height: 22, borderColor: "var(--line)", borderTopColor: "var(--text)" }} /> : <Icon name={p.playing ? "pause" : "play"} size={28} />}
        </button>
        <button className="icon-btn" onClick={() => skip(30)} aria-label="Forward 30 seconds"><Icon name="forward" size={26} label="30" /></button>
        <button className="icon-btn mini-close" onClick={stop} aria-label="Close player"><Icon name="close" size={18} /></button>
      </div>
      <div className="bar"><span style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

export function PlayerSheet() {
  const p = usePlayer();
  const rate = useStore((s) => s.settings.rate);
  const theme = useStore((s) => s.settings.theme);
  const history = useStore((s) => s.history);
  const judgments = useStore((s) => s.judgments);
  const ratings = useStore((s) => s.ratings);
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const drag = useRef<{ x: number; y: number; dy: number; at: number; active: boolean } | null>(null);

  useEffect(() => {
    if (!p.expanded) return;
    setClosing(false);
    document.documentElement.classList.add("sheet-open", "player-open");
    syncStatusBar("dark");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (e.key === " " || e.key === "k" || e.key === "K") {
        e.preventDefault();
        toggle();
      } else if (e.key === "ArrowLeft" || e.key === "j" || e.key === "J") {
        e.preventDefault();
        skip(-15);
      } else if (e.key === "ArrowRight" || e.key === "l" || e.key === "L") {
        e.preventDefault();
        skip(30);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.documentElement.classList.remove("sheet-open", "player-open");
      syncStatusBar(theme);
      window.removeEventListener("keydown", onKey);
    };
  }, [p.expanded, theme]);

  if (!p.video || !p.expanded) return null;
  const video = p.video;
  const watching = p.mode === "watch";
  const chapters = video.chapters ?? [];
  const current = chapters.findLastIndex(([t]) => t <= p.time + 0.5);
  const judgment = lookupJudgment(video.id, currentRules({ history } as never), judgments);
  const existingRating = ratings[video.id];

  function close() {
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      minimize();
    }, 230);
  }

  // Drag down from the top area (or anywhere while scrolled to the top) to minimize.
  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button, input, a, iframe")) return;
    if ((scroller.current?.scrollTop ?? 0) > 0 && !(e.target as HTMLElement).closest("[data-drag]")) return;
    drag.current = { x: e.clientX, y: e.clientY, dy: 0, at: Date.now(), active: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.y;
    const dx = Math.abs(e.clientX - d.x);
    if (!d.active && dy > 8 && dy > dx * 1.5) d.active = true;
    if (!d.active) return;
    d.dy = Math.max(0, dy);
    panel.current!.style.transition = "none";
    panel.current!.style.transform = `translateY(${d.dy}px)`;
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.active) return;
    panel.current!.style.transition = "";
    const fast = d.dy / Math.max(1, Date.now() - d.at) > 0.5;
    if (d.dy > 120 || (fast && d.dy > 40)) close();
    else panel.current!.style.transform = "";
  };

  // Finishing closes the player; the toast offers Undo.
  function done() {
    finish({ ...video, seconds: video.seconds || p.duration || null });
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      stop();
    }, 230);
  }

  const more = () =>
    showActions({
      title: video.title,
      subtitle: video.channel,
      actions: [
        {
          icon: existingRating ? "starFill" : "star",
          label: existingRating ? `Edit rating (${existingRating.score}/10)` : "Rate video (1–10)",
          run: () => openRatingSheet(video, judgment),
        },
        { icon: "done", label: "Mark as finished", run: done },
        { icon: "close", label: "Stop & close player", run: stop },
        { icon: "external", label: "Open in YouTube", run: () => openExternalUrl(`https://www.youtube.com/watch?v=${video.id}&t=${Math.floor(p.time)}s`) },
      ],
    });

  return (
    <div className={`player-root${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-label="Now playing">
      <div className="scrim" onClick={close} />
      <div ref={panel} className={`player${watching ? " wide" : ""}`} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <img className="ambient" src={`https://i.ytimg.com/vi/${video.id}/hq2.jpg`} alt="" aria-hidden="true" />
        <div className="vignette" />
        <div className="player-scroll" ref={scroller}>
          <div className="player-top" data-drag>
            <button className="icon-btn" onClick={close} aria-label="Minimize player"><Icon name="down" size={28} /></button>
            <Segmented value={p.mode} options={[["listen", "Audio"], ["watch", "Video"]]} onChange={(m) => setMode(m)} />
            <button className="icon-btn" onClick={more} aria-label="More"><Icon name="more" /></button>
          </div>

          {watching ? (
            <Watch video={video} />
          ) : (
            <div className={`artwork media${p.playing || p.loading ? "" : " paused"}`} data-drag>
              <Frame id={video.id} />
            </div>
          )}

          <h2 className="np-title">{video.title}</h2>
          <button className="np-channel" disabled={!video.channelId} onClick={() => (minimize(), openChannel(video.channelId, video.channel))}>
            <Avatar id={video.channelId} title={video.channel} size={24} />
            <span>{video.channel}{video.published ? ` · ${ago(video.published)}` : ""}</span>
            {video.channelId && <Icon name="right" size={16} />}
          </button>
          {p.error && (
            <div className="np-error" role="status">
              <span>{p.error}</span>
              {!watching && (
                <button type="button" className="np-error-btn" onClick={() => setMode("watch", false)}>
                  Watch video
                </button>
              )}
            </div>
          )}

          {!watching && (
            <>
              <Scrubber time={p.time} duration={p.duration} />
              <div className="transport">
                <button className="speed" onClick={() => setRate(RATES[(RATES.indexOf(rate) + 1) % RATES.length])} aria-label={`Playback speed ${rate}×`}>{rate}×</button>
                <button className="icon-btn" onClick={() => skip(-15)} aria-label="Back 15 seconds"><Icon name="back" size={34} label="15" /></button>
                <button className="play-btn" onClick={toggle} aria-label={p.playing ? "Pause" : "Play"}>
                  {p.loading && !p.playing ? <span className="spinner" /> : <Icon name={p.playing ? "pause" : "play"} size={34} />}
                </button>
                <button className="icon-btn" onClick={() => skip(30)} aria-label="Forward 30 seconds"><Icon name="forward" size={34} label="30" /></button>
                <button className="icon-btn" onClick={done} aria-label="Mark as finished"><Icon name="done" size={26} /></button>
              </div>
            </>
          )}

          <InlineRatingBar video={video} judgment={judgment} />

          {chapters.length > 0 && (
            <>
              <h3 className="chapters-head">Chapters</h3>
              <ol className="chapters">
                {chapters.map(([t, title], i) => (
                  <li key={t}>
                    <button
                      className={i === current ? "on" : ""}
                      onClick={() => {
                        seek(t);
                        if (!getPlayer().playing && !watching) play(video, { mode: "listen", at: t });
                      }}
                    >
                      <span className="time">{clock(t)}</span>
                      <span>{title}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Scrubber({ time, duration }: { time: number; duration: number }) {
  const [drag, setDrag] = useState<number | null>(null);
  const value = drag ?? time;
  const commit = () => {
    if (drag !== null) seek(drag);
    setDrag(null);
  };
  return (
    <div className="scrubber">
      <input
        type="range"
        min={0}
        max={Math.max(1, Math.floor(duration))}
        step={1}
        value={Math.floor(value)}
        onChange={(e) => setDrag(Number(e.target.value))}
        onPointerUp={commit}
        onTouchEnd={commit}
        onKeyUp={commit}
        aria-label="Seek"
        style={{ "--pct": `${duration ? (value / duration) * 100 : 0}%` } as React.CSSProperties}
      />
      <div className="times">
        <span>{clock(value)}</span>
        <span>−{clock(Math.max(0, duration - value))}</span>
      </div>
    </div>
  );
}

// ---------- the YouTube embed (Video mode) ----------

declare global {
  interface Window {
    YT?: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let api: Promise<any> | null = null;
function loadYouTubeApi(): Promise<any> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  api ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => {
      api = null;
      reject(new Error("Could not load YouTube player"));
    };
    document.head.append(script);
  });
  return api;
}

type EmbedError = { title: string; body: string };

function describeEmbedError(code: number): EmbedError {
  if (code === 101 || code === 150) {
    return {
      title: "Embedding disabled by uploader",
      body: "This channel doesn’t allow video playback outside YouTube.",
    };
  }
  if (code === 100) {
    return {
      title: "Video unavailable",
      body: "This video may be private or removed on YouTube.",
    };
  }
  if (code === 153) {
    return {
      title: "Video player blocked",
      body: "YouTube blocked embedded playback in this browser.",
    };
  }
  return {
    title: "Couldn’t play video here",
    body: "Try listening in Audio mode or watching on YouTube.",
  };
}

function Watch({ video }: { video: Video }) {
  const host = useRef<HTMLDivElement>(null);
  const [embedErr, setEmbedErr] = useState<EmbedError | null>(null);

  useEffect(() => {
    let player: any;
    let timer: ReturnType<typeof setInterval> | undefined;
    let cancelled = false;
    let errored = false;
    setEmbedErr(null);
    const start = Math.floor(getPlayer().time);
    const playerVars: Record<string, string | number> = {
      start,
      autoplay: 1,
      playsinline: 1,
      rel: 0,
      iv_load_policy: 3,
      ...(/^https?:$/.test(window.location.protocol) ? { origin: window.location.origin } : {}),
    };
    loadYouTubeApi()
      .then((YT) => {
        if (cancelled || !host.current) return;
        const mount = document.createElement("div");
        host.current.replaceChildren(mount);
        player = new YT.Player(mount, {
          host: "https://www.youtube-nocookie.com",
          videoId: video.id,
          width: "100%",
          height: "100%",
          playerVars,
          events: {
            onReady: () => {
              if (cancelled || errored) return;
              attachEmbed(player);
              player.setPlaybackRate?.(getState().settings.rate);
              player.playVideo();
            },
            onStateChange: (e: { data: number }) => {
              if (cancelled || errored) return;
              embedStateChanged(e.data);
            },
            onError: (e: { data: number }) => {
              if (cancelled) return;
              errored = true;
              clearInterval(timer);
              embedFailed();
              setEmbedErr(describeEmbedError(e.data));
            },
          },
        });
        timer = setInterval(embedTick, 500);
      })
      .catch(() => {
        if (cancelled) return;
        errored = true;
        embedFailed();
        setEmbedErr(describeEmbedError(-1));
      });
    return () => {
      cancelled = true;
      clearInterval(timer);
      attachEmbed(null);
      player?.destroy?.();
    };
  }, [video.id]);

  return (
    <div className="embed">
      <div className="embed-host" ref={host} />
      {embedErr && (
        <div className="embed-fallback" role="status">
          <div className="t">{embedErr.title}</div>
          <div className="s">{embedErr.body}</div>
          <div className="actions">
            <button className="pill primary" onClick={() => setMode("listen", false)}>
              <Icon name="headphones" size={16} />
              Listen in Audio
            </button>
            <button
              className="pill"
              onClick={() => {
                const t = Math.floor(getPlayer().time);
                openExternalUrl(`https://www.youtube.com/watch?v=${video.id}${t > 0 ? `&t=${t}s` : ""}`);
              }}
            >
              <Icon name="external" size={15} />
              Open in YouTube
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
