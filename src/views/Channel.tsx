import { useEffect, useMemo, useState } from "react";
import { fetchChannelPage } from "../lib/feed";
import { lookupJudgment } from "../lib/filter";
import { goBack, intent } from "../lib/nav";
import { play, usePlayer } from "../lib/player";
import { currentRules, useStore } from "../lib/store";
import type { ChannelPage } from "../lib/types";
import { follow, openVideoActions, unfollow } from "./actions";
import { clockLong } from "./Feed";
import { Avatar, Frame, Icon, ago, span } from "./ui";

/** Every episode from one channel, newest first. Your algorithm's rules don't apply here: you asked to see it all. */
export function Channel({ id }: { id: string }) {
  const followed = useStore((s) => s.channels.find((c) => c.id === id));
  const feed = useStore((s) => s.feeds[id]);
  const progress = useStore((s) => s.progress);
  const frames = useStore((s) => s.settings.frames);
  const judgments = useStore((s) => s.judgments);
  const history = useStore((s) => s.history);
  const nowPlaying = usePlayer((p) => p.video?.id ?? null);
  const [openedAs] = useState(intent.channelTitle);
  const [pages, setPages] = useState<ChannelPage[]>([]);
  const [status, setStatus] = useState<"loading" | "idle" | "failed">("loading");

  const load = async (page: number) => {
    setStatus("loading");
    try {
      const next = await fetchChannelPage(id, page);
      setPages((p) => [...p.slice(0, page - 1), next]);
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  };

  useEffect(() => {
    load(1);
  }, []);

  const info = pages[0];
  const title = info?.title || followed?.title || feed?.title || openedAs || "Channel";

  // The latest uploads are already on the phone for channels you follow, with exact dates and chapters.
  // Show them right away, and keep preferring them over the same videos from the full list.
  const videos = useMemo(() => {
    const known = new Map((feed?.videos ?? []).map((v) => [v.id, v]));
    if (!pages.length) return [...known.values()];
    const byId = new Map(pages.flatMap((p) => p.videos).map((v) => [v.id, known.get(v.id) ?? v]));
    return [...byId.values()];
  }, [pages, feed]);

  const more = pages.length > 0 && pages[pages.length - 1].more;

  return (
    <div className="view">
      <div className="back-bar">
        <button className="btn-back" onClick={goBack}><Icon name="left" size={22} /> Back</button>
      </div>

      <div className="narrow">
        <header className="channel-head">
          <Avatar id={id} title={title} size={64} />
          <div className="who">
            <h1>{title}</h1>
            <p>{[info?.handle, info?.subscribers?.replace(" ", "\u00a0")].filter(Boolean).join(" · ") || "\u00a0"}</p>
          </div>
          {followed ? (
            <button className="btn" onClick={() => unfollow(id, title)} aria-label={`Unfollow ${title}`}>Following</button>
          ) : (
            <button className="btn accent" onClick={() => follow(id, title)}>Follow</button>
          )}
        </header>

        <ul className="episodes">
          {videos.map((video) => {
            const p = progress[video.id];
            const fraction = p && !p.done && p.d ? p.t / p.d : 0;
            return (
              <li key={video.id} className={p?.done ? "played" : ""}>
                <button className="compact" onClick={() => play(video)}>
                  {frames && (
                    <div className="media">
                      <Frame id={video.id} size="medium" />
                      {video.seconds && <span className="badge">{clockLong(video.seconds)}</span>}
                      {fraction > 0 && <div className="progress"><span style={{ width: `${fraction * 100}%` }} /></div>}
                    </div>
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div className="t">{video.title}</div>
                    <div className="s">
                      {nowPlaying === video.id && <span className="playing">Playing · </span>}
                      {ago(video.published)}
                      {!frames && video.seconds ? ` · ${span(video.seconds)}` : ""}
                      {p?.done ? " · Played" : fraction > 0.01 ? <> · <span className="left">{span(p.d - p.t)} left</span></> : null}
                    </div>
                  </div>
                </button>
                <button
                  className="icon-btn"
                  onClick={() => openVideoActions(video, lookupJudgment(video.id, currentRules({ history } as never), judgments))}
                  aria-label={`More actions for ${video.title}`}
                >
                  <Icon name="more" size={20} />
                </button>
              </li>
            );
          })}
        </ul>

        <div className="more-row" role="status">
          {status === "loading" ? (
            <p>Loading episodes…</p>
          ) : status === "failed" ? (
            <>
              <p>Couldn’t load {videos.length ? "more episodes" : "this channel"}.</p>
              <button className="btn" onClick={() => load(pages.length + 1)}>Try again</button>
            </>
          ) : more ? (
            <button className="btn" onClick={() => load(pages.length + 1)}>Show older episodes</button>
          ) : (
            <p>{videos.length ? "That’s every episode." : "No long-form episodes here."}</p>
          )}
        </div>
      </div>
    </div>
  );
}
