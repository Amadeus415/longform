import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { activeChapterIndex, chapterDuration, chapterProgress, formatSectionSpan } from "../lib/chapters";
import { clock, lookupJudgment } from "../lib/filter";
import { openChannel } from "../lib/nav";
import { haptic, openExternalUrl, syncStatusBar } from "../lib/native";
import {
  RATES,
  attachEmbed,
  close as stop,
  embedFailed,
  embedReady,
  embedStateChanged,
  embedTick,
  expand,
  getPlayer,
  jumpToChapter,
  minimize,
  prepareMinimize,
  seek,
  setMode,
  setRate,
  shouldAutoplayWatch,
  skip,
  stepChapter,
  toggle,
  usePlayer,
} from "../lib/player";
import { currentRules, getState, useStore } from "../lib/store";
import type { Chapter, Video } from "../lib/types";
import { finish } from "./actions";
import { InlineRatingBar, openRatingSheet } from "./Rating";
import { Avatar, Frame, Icon, Segmented, ago, showActions } from "./ui";

// ---------- MiniPlayer (granular subscriptions so timeupdate never re-renders the whole bar) ----------

function MiniProgress() {
  const pct = usePlayer((p) => (p.duration > 0 ? Math.min(1, Math.max(0, p.time / p.duration)) : 0));
  return (
    <div className="bar" aria-hidden="true">
      <span style={{ transform: `scaleX(${pct})` }} />
    </div>
  );
}

export function MiniPlayer() {
  const video = usePlayer((p) => p.video);
  const expanded = usePlayer((p) => p.expanded);
  const playing = usePlayer((p) => p.playing);
  const loading = usePlayer((p) => p.loading);
  const switching = usePlayer((p) => p.switching);
  const error = usePlayer((p) => p.error);

  const visible = Boolean(video);
  useEffect(() => {
    document.documentElement.classList.toggle("has-mini", visible);
  }, [visible]);

  if (!video || expanded) return null;

  return (
    <div className="mini glass" role="region" aria-label="Now playing">
      <img className="mini-glow" src={`https://i.ytimg.com/vi/${video.id}/mq2.jpg`} alt="" aria-hidden="true" />
      <div className="mini-body">
        <button className="mini-open" onClick={expand} aria-label="Open player">
          <span className="media"><Frame id={video.id} size="small" /></span>
          <span style={{ minWidth: 0 }}>
            <div className="t">{video.title}</div>
            <div className="s">
              {error ? "Audio unavailable · Tap to watch" : switching ? "Switching to Audio…" : video.channel}
            </div>
          </span>
        </button>
        <button className="icon-btn" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
          {loading && !playing ? (
            <span className="spinner" style={{ width: 22, height: 22, borderColor: "var(--line)", borderTopColor: "var(--text)" }} />
          ) : (
            <Icon name={playing ? "pause" : "play"} size={28} />
          )}
        </button>
        <button className="icon-btn" onClick={() => skip(30)} aria-label="Forward 30 seconds">
          <Icon name="forward" size={26} label="30" />
        </button>
        <button className="icon-btn mini-close" onClick={stop} aria-label="Close player">
          <Icon name="close" size={18} />
        </button>
      </div>
      <MiniProgress />
    </div>
  );
}

// ---------- Full Player Sheet ----------

export function PlayerSheet() {
  const video = usePlayer((p) => p.video);
  const mode = usePlayer((p) => p.mode);
  const expanded = usePlayer((p) => p.expanded);
  const playing = usePlayer((p) => p.playing);
  const loading = usePlayer((p) => p.loading);
  const switching = usePlayer((p) => p.switching);
  const duration = usePlayer((p) => p.duration);
  const error = usePlayer((p) => p.error);

  const rate = useStore((s) => s.settings.rate);
  const theme = useStore((s) => s.settings.theme);
  const history = useStore((s) => s.history);
  const judgments = useStore((s) => s.judgments);
  const ratings = useStore((s) => s.ratings);

  const panel = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const sectionsRef = useRef<HTMLElement>(null);
  const [closing, setClosing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [watchActivated, setWatchActivated] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [showBusyPill, setShowBusyPill] = useState(false);
  const drag = useRef<{ x: number; y: number; dy: number; at: number; active: boolean } | null>(null);

  const watching = mode === "watch";

  // Keep the YouTube iframe lazily mounted once Video mode is entered while the sheet stays open,
  // so toggling Audio ↔ Video for the same video is instant with zero iframe reload.
  useEffect(() => {
    if (!expanded) {
      setWatchActivated(false);
      setVideoReady(false);
      return;
    }
    if (watching) setWatchActivated(true);
  }, [expanded, watching]);

  // Preload YouTube IFrame API in idle time once the player opens so switching to Video has zero script latency.
  useEffect(() => {
    if (!expanded) return;
    preloadYouTubeApi();
  }, [expanded]);

  // Only show a subtle status pill if switching/loading takes longer than 280ms (avoids flashing on instant switches).
  useEffect(() => {
    const busy = switching || (watching && loading && !videoReady);
    if (!busy) {
      setShowBusyPill(false);
      return;
    }
    const timer = setTimeout(() => setShowBusyPill(true), 280);
    return () => clearTimeout(timer);
  }, [switching, watching, loading, videoReady]);

  const close = useCallback(() => {
    // Kick off Video → Audio handoff synchronously inside the tap/Esc/drag gesture before the close animation!
    prepareMinimize();
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      minimize();
    }, 220);
  }, []);

  useEffect(() => {
    if (!expanded) return;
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
      } else if (e.key === "v" || e.key === "V") {
        e.preventDefault();
        haptic("light");
        setMode(getPlayer().mode === "watch" ? "listen" : "watch");
      } else if (e.key === "[") {
        e.preventDefault();
        stepChapter(-1);
      } else if (e.key === "]") {
        e.preventDefault();
        stepChapter(1);
      } else if (e.key === "<" || e.key === ">") {
        e.preventDefault();
        const curRate = getState().settings.rate;
        const idx = RATES.indexOf(curRate);
        const nextIdx = e.key === ">" ? Math.min(RATES.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (nextIdx !== idx && nextIdx >= 0) setRate(RATES[nextIdx]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.documentElement.classList.remove("sheet-open", "player-open");
      syncStatusBar(theme);
      window.removeEventListener("keydown", onKey);
    };
  }, [expanded, theme, close]);

  if (!video || !expanded) return null;

  const chapters = video.chapters ?? [];
  const hasChapters = chapters.length > 0;
  const effectiveDuration = duration || video.seconds || 0;
  const judgment = lookupJudgment(video.id, currentRules({ history } as never), judgments);
  const existingRating = ratings[video.id];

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
    if (!d.active && dy > 8 && dy > dx * 1.5) {
      d.active = true;
      setDragging(true);
    }
    if (!d.active) return;
    d.dy = Math.max(0, dy);
    if (panel.current) {
      panel.current.style.transition = "none";
      panel.current.style.transform = `translateY(${d.dy}px)`;
    }
    if (scrim.current) {
      scrim.current.style.transition = "none";
      scrim.current.style.opacity = String(Math.max(0, 1 - d.dy / 420));
    }
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.active) return;
    setDragging(false);
    if (panel.current) panel.current.style.transition = "";
    if (scrim.current) scrim.current.style.transition = "";
    const fast = d.dy / Math.max(1, Date.now() - d.at) > 0.5;
    if (d.dy > 120 || (fast && d.dy > 40)) {
      close();
    } else {
      if (panel.current) panel.current.style.transform = "";
      if (scrim.current) scrim.current.style.opacity = "";
    }
  };

  function done() {
    finish({ ...video!, seconds: video!.seconds || effectiveDuration || null });
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      stop();
    }, 220);
  }

  const cycleRate = () => {
    haptic("light");
    setRate(RATES[(RATES.indexOf(rate) + 1) % RATES.length]);
  };

  const scrollToSections = () => {
    sectionsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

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
        {
          icon: "external",
          label: "Open in YouTube",
          run: () => openExternalUrl(`https://www.youtube.com/watch?v=${video.id}&t=${Math.floor(getPlayer().time)}s`),
        },
      ],
    });

  const showEmbedLayer = watching && videoReady && !switching;

  return (
    <div className={`player-root${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-label="Now playing">
      <div ref={scrim} className="scrim" onClick={close} />
      <div
        ref={panel}
        className={`player${watching ? " wide" : ""}${hasChapters ? " has-chapters" : ""}${dragging ? " dragging" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* Lightweight mq2 frame promoted to its own GPU layer for zero-jank 60px ambient glow */}
        <img className="ambient" src={`https://i.ytimg.com/vi/${video.id}/mq2.jpg`} alt="" aria-hidden="true" />
        <div className="vignette" />

        <div className="player-shell">
          <div className="player-top" data-drag>
            <button className="icon-btn" onClick={close} aria-label="Minimize player">
              <Icon name="down" size={28} />
            </button>
            <Segmented
              value={mode}
              options={[["listen", "Audio"], ["watch", "Video"]]}
              onChange={(m) => {
                haptic("light");
                setMode(m);
              }}
            />
            <button className="icon-btn" onClick={more} aria-label="More">
              <Icon name="more" />
            </button>
          </div>

          <div className="player-body">
            <div className="player-main" ref={scroller}>
              {/* Unified 16:9 stage: poster stays crisp underneath while YouTube loads/crossfades (zero black flash) */}
              <div className={`player-stage${watching ? " is-watch" : ""}${!watching && !playing && !loading ? " paused" : ""}`} data-drag={!watching || undefined}>
                <div className={`stage-artwork${showEmbedLayer ? " hidden" : ""}`}>
                  <Frame id={video.id} priority />
                </div>

                {watchActivated && (
                  <Watch
                    video={video}
                    active={watching}
                    visible={showEmbedLayer}
                    onReadyChange={setVideoReady}
                  />
                )}

                {showBusyPill && (
                  <div className="stage-status" role="status" aria-live="polite">
                    <span className="spinner-mini" />
                    <span>{watching ? "Switching to Video…" : "Switching to Audio…"}</span>
                  </div>
                )}
              </div>

              {watching && (
                <div className="watch-bar">
                  <button className="watch-pill" onClick={cycleRate} aria-label={`Playback speed ${rate}×`}>
                    {rate}×
                  </button>
                  <button className="watch-pill icon-only" onClick={() => (haptic("light"), skip(-15))} aria-label="Back 15 seconds">
                    <Icon name="back" size={22} label="15" />
                  </button>
                  <button className="watch-pill icon-only" onClick={() => (haptic("light"), skip(30))} aria-label="Forward 30 seconds">
                    <Icon name="forward" size={22} label="30" />
                  </button>
                  {hasChapters ? (
                    <ActiveSectionChip chapters={chapters} onOpenSections={scrollToSections} />
                  ) : (
                    <span className="watch-spacer" />
                  )}
                  <button className="watch-pill icon-only" onClick={done} aria-label="Mark as finished" title="Mark as finished">
                    <Icon name="done" size={20} />
                  </button>
                </div>
              )}

              <h2 className="np-title">{video.title}</h2>
              <button
                className="np-channel"
                disabled={!video.channelId}
                onClick={() => {
                  prepareMinimize();
                  minimize();
                  openChannel(video.channelId, video.channel);
                }}
              >
                <Avatar id={video.channelId} title={video.channel} size={24} />
                <span>
                  {video.channel}
                  {video.published ? ` · ${ago(video.published)}` : ""}
                </span>
                {video.channelId && <Icon name="right" size={16} />}
              </button>

              {error && (
                <div className="np-error" role="status">
                  <span>{error}</span>
                  {!watching && (
                    <button type="button" className="np-error-btn" onClick={() => setMode("watch", false, { autoplay: true })}>
                      Watch video
                    </button>
                  )}
                </div>
              )}

              {!watching && (
                <>
                  <Scrubber duration={effectiveDuration} chapters={chapters} onOpenSections={scrollToSections} />
                  <div className="transport">
                    <button className="speed" onClick={cycleRate} aria-label={`Playback speed ${rate}×`}>
                      {rate}×
                    </button>
                    <button className="icon-btn" onClick={() => (haptic("light"), skip(-15))} aria-label="Back 15 seconds">
                      <Icon name="back" size={34} label="15" />
                    </button>
                    <button className="play-btn" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
                      {loading && !playing ? <span className="spinner" /> : <Icon name={playing ? "pause" : "play"} size={34} />}
                    </button>
                    <button className="icon-btn" onClick={() => (haptic("light"), skip(30))} aria-label="Forward 30 seconds">
                      <Icon name="forward" size={34} label="30" />
                    </button>
                    <button className="icon-btn" onClick={done} aria-label="Mark as finished">
                      <Icon name="done" size={26} />
                    </button>
                  </div>
                </>
              )}

              <InlineRatingBar video={video} judgment={judgment} />

              {/* Mobile / Audio inline breakdown */}
              {hasChapters && !watching && (
                <ChaptersBreakdown refEl={sectionsRef} chapters={chapters} duration={effectiveDuration} />
              )}
              {hasChapters && watching && (
                <div className="chapters-mobile-slot">
                  <ChaptersBreakdown refEl={sectionsRef} chapters={chapters} duration={effectiveDuration} />
                </div>
              )}
            </div>

            {/* Desktop side-by-side breakdown panel in Watch mode */}
            {hasChapters && watching && (
              <aside className="player-aside" aria-label="Video sections">
                <ChaptersBreakdown chapters={chapters} duration={effectiveDuration} compact />
              </aside>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- Active Section Chip (Watch Action Strip) ----------

const ActiveSectionChip = memo(function ActiveSectionChip({
  chapters,
  onOpenSections,
}: {
  chapters: readonly Chapter[];
  onOpenSections: () => void;
}) {
  const current = usePlayer((p) => activeChapterIndex(chapters, p.time));
  const idx = current >= 0 ? current : 0;
  const [, title] = chapters[idx];

  return (
    <div className="watch-section-group">
      <button
        className="watch-pill icon-only"
        onClick={() => stepChapter(-1)}
        aria-label="Previous section"
        title="Previous section ([)"
      >
        <Icon name="left" size={18} />
      </button>
      <button className="watch-section-pill" onClick={onOpenSections} title={title}>
        <span className="watch-section-num">{idx + 1}/{chapters.length}</span>
        <span className="watch-section-title">{title}</span>
      </button>
      <button
        className="watch-pill icon-only"
        disabled={idx >= chapters.length - 1}
        onClick={() => stepChapter(1)}
        aria-label="Next section"
        title="Next section (])"
      >
        <Icon name="right" size={18} />
      </button>
    </div>
  );
});

// ---------- Audio Scrubber with Chapter Notches & Live Section Preview ----------

const Scrubber = memo(function Scrubber({
  duration,
  chapters,
  onOpenSections,
}: {
  duration: number;
  chapters: readonly Chapter[];
  onOpenSections: () => void;
}) {
  const time = usePlayer((p) => p.time);
  const [drag, setDrag] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const lastDragChapter = useRef<number>(-1);

  const value = drag ?? time;
  const pct = duration > 0 ? Math.min(100, Math.max(0, (value / duration) * 100)) : 0;
  const chapterIdx = activeChapterIndex(chapters, value);
  const currentTitle = chapterIdx >= 0 ? chapters[chapterIdx][1] : null;

  const commit = useCallback(() => {
    if (dragRef.current !== null) {
      const target = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      seek(target);
    }
  }, []);

  // Guarantee commit even if pointer is released outside the slider track.
  useEffect(() => {
    if (drag === null) return;
    window.addEventListener("pointerup", commit);
    window.addEventListener("pointercancel", commit);
    return () => {
      window.removeEventListener("pointerup", commit);
      window.removeEventListener("pointercancel", commit);
    };
  }, [drag !== null, commit]);

  const ticks = useMemo(() => {
    if (!chapters.length || duration <= 0) return [];
    return chapters
      .slice(1)
      .map(([t]) => (t / duration) * 100)
      .filter((p) => p > 1 && p < 99);
  }, [chapters, duration]);

  return (
    <div className={`scrubber${drag !== null ? " scrubbing" : ""}`}>
      {chapters.length > 0 && currentTitle && (
        <div className="scrubber-chapter-row">
          <button
            type="button"
            className="scrubber-chapter-step"
            onClick={() => stepChapter(-1)}
            aria-label="Previous section"
          >
            <Icon name="left" size={15} />
          </button>
          <button type="button" className="scrubber-chapter-label" onClick={onOpenSections}>
            <span className="scrubber-chapter-idx">
              {chapterIdx + 1}/{chapters.length}
            </span>
            <span className="scrubber-chapter-name">{currentTitle}</span>
          </button>
          <button
            type="button"
            className="scrubber-chapter-step"
            disabled={chapterIdx >= chapters.length - 1}
            onClick={() => stepChapter(1)}
            aria-label="Next section"
          >
            <Icon name="right" size={15} />
          </button>
        </div>
      )}

      <div className="scrubber-track-wrap">
        {ticks.length > 0 && (
          <div className="scrubber-ticks" aria-hidden="true">
            {ticks.map((pos) => (
              <span key={pos} style={{ left: `${pos}%` }} />
            ))}
          </div>
        )}
        <input
          type="range"
          min={0}
          max={Math.max(1, Math.floor(duration))}
          step={1}
          value={Math.floor(value)}
          onChange={(e) => {
            const next = Number(e.target.value);
            dragRef.current = next;
            setDrag(next);
            if (chapters.length) {
              const idx = activeChapterIndex(chapters, next);
              if (idx !== lastDragChapter.current) {
                lastDragChapter.current = idx;
                haptic("light");
              }
            }
          }}
          onPointerUp={commit}
          onTouchEnd={commit}
          onKeyUp={commit}
          onBlur={commit}
          aria-label="Seek"
          style={{ "--pct": `${pct}%` } as React.CSSProperties}
        />
      </div>

      <div className="times">
        <span>{clock(value)}</span>
        <span>−{clock(Math.max(0, duration - value))}</span>
      </div>
    </div>
  );
});

// ---------- Video Breakdown / Sections ----------

function ActiveSectionFill({
  chapters,
  index,
  duration,
}: {
  chapters: readonly Chapter[];
  index: number;
  duration: number;
}) {
  const frac = usePlayer((p) => chapterProgress(chapters, index, p.time, duration));
  return <span className="chapter-fill" style={{ transform: `scaleX(${frac})` }} aria-hidden="true" />;
}

const BreakdownTimeline = memo(function BreakdownTimeline({
  chapters,
  duration,
  current,
}: {
  chapters: readonly Chapter[];
  duration: number;
  current: number;
}) {
  const segments = useMemo(() => {
    const total = Math.max(duration, chapters[chapters.length - 1]?.[0] ?? 1);
    return chapters.map(([t, title], i) => {
      const len = chapterDuration(chapters, i, total);
      const weight = Math.max(len, total * 0.03);
      return { t, title, len, weight };
    });
  }, [chapters, duration]);

  return (
    <div className="breakdown-bar" role="group" aria-label="Section timeline">
      {segments.map((seg, i) => {
        const isCurrent = i === current;
        const isPast = current >= 0 && i < current;
        return (
          <button
            key={seg.t}
            type="button"
            className={`breakdown-seg${isCurrent ? " on" : isPast ? " past" : ""}`}
            style={{ flexGrow: seg.weight }}
            onClick={() => jumpToChapter(seg.t)}
            title={`${clock(seg.t)} · ${seg.title}`}
            aria-label={`Jump to ${seg.title} at ${clock(seg.t)}`}
          >
            {isCurrent && <ActiveSectionFill chapters={chapters} index={i} duration={duration} />}
          </button>
        );
      })}
    </div>
  );
});

const ChaptersBreakdown = memo(function ChaptersBreakdown({
  chapters,
  duration,
  refEl,
  compact = false,
}: {
  chapters: readonly Chapter[];
  duration: number;
  refEl?: React.RefObject<HTMLElement | null>;
  compact?: boolean;
}) {
  // Only re-renders when the active chapter index changes (once every several minutes!).
  const current = usePlayer((p) => activeChapterIndex(chapters, p.time));
  const listRef = useRef<HTMLOListElement>(null);

  // Smoothly keep the active section visible inside the desktop side panel without hijacking manual scroll.
  useEffect(() => {
    if (!compact || current < 0 || !listRef.current) return;
    const item = listRef.current.children[current] as HTMLElement | undefined;
    item?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [compact, current]);

  return (
    <section ref={refEl} className={`chapters-section${compact ? " compact" : ""}`} aria-label="Video breakdown">
      <div className="chapters-head-row">
        <div className="chapters-head-meta">
          <h3 className="chapters-head">Sections</h3>
          <span className="chapters-count">
            {current >= 0 ? `${current + 1} / ${chapters.length}` : `${chapters.length}`}
          </span>
        </div>
        <div className="chapters-step-btns">
          <button
            type="button"
            className="chapter-step-btn"
            onClick={() => stepChapter(-1)}
            aria-label="Previous section"
            title="Previous section ([)"
          >
            <Icon name="left" size={16} />
          </button>
          <button
            type="button"
            className="chapter-step-btn"
            disabled={current >= chapters.length - 1}
            onClick={() => stepChapter(1)}
            aria-label="Next section"
            title="Next section (])"
          >
            <Icon name="right" size={16} />
          </button>
        </div>
      </div>

      <BreakdownTimeline chapters={chapters} duration={duration} current={current} />

      <ol className="chapters" ref={listRef}>
        {chapters.map(([t, title], i) => {
          const isCurrent = i === current;
          const isPast = current >= 0 && i < current;
          const len = chapterDuration(chapters, i, duration);
          const spanText = formatSectionSpan(len);
          return (
            <li key={t}>
              <button
                type="button"
                className={`${isCurrent ? "on" : isPast ? "past" : ""}`}
                aria-current={isCurrent ? "true" : undefined}
                onClick={() => jumpToChapter(t)}
              >
                {isCurrent && <ActiveSectionFill chapters={chapters} index={i} duration={duration} />}
                <span className="time">{clock(t)}</span>
                <span className="chapter-title">{title}</span>
                {spanText && <span className="chapter-len">{spanText}</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
});

// ---------- YouTube Embed (kept warm across Audio ↔ Video switches) ----------

declare global {
  interface Window {
    YT?: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<any> | null = null;
function loadYouTubeApi(): Promise<any> {
  if (typeof window === "undefined") return Promise.reject(new Error("No window"));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  apiPromise ??= new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve(window.YT);
    };
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://www.youtube.com/iframe_api"]');
    if (existing) return;
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => {
      apiPromise = null;
      reject(new Error("Could not load YouTube player"));
    };
    document.head.append(script);
  });
  return apiPromise;
}

function preloadYouTubeApi(): void {
  if (typeof window === "undefined" || window.YT?.Player || apiPromise) return;
  const run = () => loadYouTubeApi().catch(() => {});
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 2500 });
  } else {
    setTimeout(run, 400);
  }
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

const Watch = memo(function Watch({
  video,
  active,
  visible,
  onReadyChange,
}: {
  video: Video;
  active: boolean;
  visible: boolean;
  onReadyChange: (ready: boolean) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const playerRef = useRef<any>(null);
  const loadedIdRef = useRef<string | null>(null);
  const latestIdRef = useRef<string>(video.id);
  const [embedErr, setEmbedErr] = useState<EmbedError | null>(null);
  const [mountKey, setMountKey] = useState(0);

  latestIdRef.current = video.id;

  // If a previous video errored and the user switches to a different video, mount a fresh player.
  useEffect(() => {
    if (embedErr && loadedIdRef.current !== video.id) {
      setEmbedErr(null);
      setMountKey((k) => k + 1);
    }
  }, [video.id, embedErr]);

  // Mount the YouTube player once per open sheet; reuse it via loadVideoById if the video changes!
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let errored = false;

    const initialId = latestIdRef.current;
    const start = Math.floor(getPlayer().time);
    const autoplay = shouldAutoplayWatch() ? 1 : 0;

    setEmbedErr(null);
    onReadyChange(false);

    const playerVars: Record<string, string | number> = {
      start,
      autoplay,
      playsinline: 1,
      rel: 0,
      iv_load_policy: 3,
      modestbranding: 1,
      enablejsapi: 1,
      fs: 1,
      ...(/^https?:$/.test(window.location.protocol) ? { origin: window.location.origin } : {}),
    };

    loadYouTubeApi()
      .then((YT) => {
        if (cancelled || !host.current) return;
        const videoId = latestIdRef.current || initialId;
        const mount = document.createElement("div");
        host.current.replaceChildren(mount);
        const player = new YT.Player(mount, {
          host: "https://www.youtube-nocookie.com",
          videoId,
          width: "100%",
          height: "100%",
          playerVars,
          events: {
            onReady: () => {
              if (cancelled || errored) return;
              playerRef.current = player;
              loadedIdRef.current = videoId;
              embedReady(player, videoId);
              if (!shouldAutoplayWatch()) {
                onReadyChange(true);
              } else {
                // Safety reveal in case the browser blocks iframe autoplay and stays unstarted (-1).
                revealTimer = setTimeout(() => {
                  if (!cancelled && !errored) onReadyChange(true);
                }, 1400);
              }
            },
            onStateChange: (e: { data: number }) => {
              if (cancelled || errored) return;
              if (e.data === 1 || e.data === 2 || e.data === 5) {
                clearTimeout(revealTimer);
                onReadyChange(true);
              }
              embedStateChanged(e.data);
            },
            onError: (e: { data: number }) => {
              if (cancelled) return;
              errored = true;
              playerRef.current = null;
              loadedIdRef.current = videoId;
              clearInterval(timer);
              clearTimeout(revealTimer);
              onReadyChange(false);
              embedFailed();
              setEmbedErr(describeEmbedError(e.data));
            },
          },
        });
        playerRef.current = player;
        timer = setInterval(embedTick, 250);
      })
      .catch(() => {
        if (cancelled) return;
        errored = true;
        loadedIdRef.current = initialId;
        onReadyChange(false);
        embedFailed();
        setEmbedErr(describeEmbedError(-1));
      });

    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(revealTimer);
      attachEmbed(null);
      const p = playerRef.current;
      playerRef.current = null;
      loadedIdRef.current = null;
      try {
        p?.destroy?.();
      } catch {}
    };
  }, [mountKey]);

  // Fast video switch without destroying the iframe when the player is already booted.
  useEffect(() => {
    if (embedErr) return;
    const player = playerRef.current;
    if (!player || !loadedIdRef.current || loadedIdRef.current === video.id) return;
    loadedIdRef.current = video.id;
    onReadyChange(false);
    try {
      const startSeconds = Math.floor(getPlayer().time);
      if (active && shouldAutoplayWatch() && player.loadVideoById) {
        player.loadVideoById({ videoId: video.id, startSeconds });
      } else if (player.cueVideoById) {
        player.cueVideoById({ videoId: video.id, startSeconds });
      }
      attachEmbed(player, video.id);
      player.setPlaybackRate?.(getState().settings.rate);
    } catch {}
  }, [video.id, active, embedErr, onReadyChange]);

  return (
    <div
      className={`embed${active ? " active" : ""}${visible && !embedErr ? " visible" : ""}`}
      aria-hidden={!active}
    >
      <div className="embed-host" ref={host} />
      {embedErr && active && (
        <div className="embed-fallback" role="status">
          <div className="t">{embedErr.title}</div>
          <div className="s">{embedErr.body}</div>
          <div className="actions">
            <button className="pill primary" onClick={() => setMode("listen", false, { autoplay: true })}>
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
});
