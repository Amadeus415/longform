import { useMemo } from "react";
import { play } from "../lib/player";
import { useStore } from "../lib/store";
import type { Video, VideoRating } from "../lib/types";
import { openRatingSheet, scoreTone } from "./Rating";
import { BackBar, Frame, ago } from "./ui";

const toVideo = (r: VideoRating): Video => ({
  id: r.videoId,
  title: r.title,
  channel: r.channel,
  channelId: r.channelId,
  published: r.published ?? new Date(r.ratedAt).toISOString(),
  seconds: r.seconds,
  source: r.source,
});

/** Every video you've rated, newest first. Tap a score to change it. */
export function Ratings() {
  const ratings = useStore((s) => s.ratings);
  const list = useMemo(() => Object.values(ratings).sort((a, b) => b.ratedAt - a.ratedAt), [ratings]);
  return (
    <div className="view">
      <BackBar />
      <div className="narrow">
        <header className="large-title">
          <div>
            <h1>Ratings</h1>
            <p className="subtitle">Discover shows more of what you rate highly, and less of what you don’t.</p>
          </div>
        </header>
        {!list.length && (
          <div className="empty">
            <h3>No ratings yet</h3>
            <p>Rate a video from the player, or from its ⋯ menu.</p>
          </div>
        )}
        <ul className="episodes">
          {list.map((r) => (
            <li key={r.videoId}>
              <button className="compact" onClick={() => play(toVideo(r))}>
                <div className="media"><Frame id={r.videoId} size="medium" /></div>
                <div style={{ minWidth: 0 }}>
                  <div className="t">{r.title || r.videoId}</div>
                  <div className="s">{r.channel && `${r.channel} · `}Rated {ago(new Date(r.ratedAt).toISOString()).toLowerCase()}</div>
                </div>
              </button>
              <button className={`score press tone-${scoreTone(r.score)}`} onClick={() => openRatingSheet(toVideo(r))} aria-label={`Rated ${r.score} out of 10. Change rating`}>
                {r.score}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
