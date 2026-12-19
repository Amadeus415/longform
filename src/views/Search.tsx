import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "../lib/api";
import { contains } from "../lib/filter";
import { navigate, openChannel } from "../lib/nav";
import { play } from "../lib/player";
import { useStore } from "../lib/store";
import type { Video } from "../lib/types";
import { useFeed } from "../lib/useFeed";
import { openVideoActions } from "./actions";
import { Avatar, Frame, Icon, Sheet, ago, span } from "./ui";

function extractYoutubeVideoId(input: string): string | null {
  const s = input.trim();
  if (!/(?:youtube\.com|youtu\.be)\//i.test(s)) return null;
  const match =
    s.match(/[?&]v=([\w-]{11})\b/) ??
    s.match(/youtu\.be\/([\w-]{11})\b/) ??
    s.match(/youtube\.com\/(?:shorts|live|embed)\/([\w-]{11})\b/);
  return match?.[1] ?? null;
}

/** Search what's already here (hidden videos too), or paste any YouTube video URL to play distraction-free. */
export function Search({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [linkedVideo, setLinkedVideo] = useState<Video | null>(null);
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const channels = useStore((s) => s.channels);
  const { all, hidden, judgments } = useFeed();
  const hiddenWhy = useMemo(() => new Map(hidden.map((h) => [h.video.id, h.reason])), [hidden]);
  const q = query.trim();
  const pastedVideoId = useMemo(() => extractYoutubeVideoId(q), [q]);

  useEffect(() => {
    if (!pastedVideoId) {
      setLinkedVideo(null);
      setLinkLoading(false);
      setLinkError(null);
      return;
    }
    const existing = all.find((v) => v.id === pastedVideoId);
    if (existing) {
      setLinkedVideo(existing);
      setLinkLoading(false);
      setLinkError(null);
      return;
    }
    const ac = new AbortController();
    setLinkLoading(true);
    setLinkError(null);
    setLinkedVideo(null);
    apiFetch(`/api/video/${encodeURIComponent(pastedVideoId)}`, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("Couldn’t load that YouTube video.");
        return (await res.json()) as Video;
      })
      .then((video) => {
        if (!ac.signal.aborted) {
          setLinkedVideo(video);
          setLinkLoading(false);
        }
      })
      .catch((err) => {
        if (!ac.signal.aborted) {
          setLinkLoading(false);
          setLinkError((err as Error).message || "Couldn’t load that YouTube video.");
        }
      });
    return () => ac.abort();
  }, [pastedVideoId, all]);

  const videos = useMemo(() => {
    if (!q || pastedVideoId) return [];
    const words = q.split(/\s+/);
    const seen = new Set<string>();
    return all
      .filter((v) => words.every((w) => contains(`${v.title} ${v.channel}`, `${w}*`)) && !seen.has(v.id) && seen.add(v.id))
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
      .slice(0, 40);
  }, [all, q, pastedVideoId]);
  const matchingChannels = q && !pastedVideoId ? channels.filter((c) => contains(c.title, `${q}*`)) : [];

  return (
    <Sheet onClose={onClose} label="Search" full>
      <div className="search-head">
        <label className="field">
          <Icon name="search" size={20} />
          <input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search videos, channels, or paste a YouTube link"
            enterKeyHint="search"
            autoCorrect="off"
          />
        </label>
        <button className="cancel" onClick={onClose}>Cancel</button>
      </div>

      {pastedVideoId && (
        <>
          <div className="search-section">Play pasted YouTube link</div>
          {linkLoading && <p className="empty">Loading video details…</p>}
          {linkError && <p className="empty">{linkError}</p>}
          {linkedVideo && (
            <div className="link-play-card">
              <div className="compact" style={{ padding: 0 }}>
                <div className="media"><Frame id={linkedVideo.id} size="medium" /></div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="t">{linkedVideo.title}</div>
                  <div className="s">
                    {linkedVideo.channel}
                    {linkedVideo.seconds ? ` · ${span(linkedVideo.seconds)}` : ""}
                  </div>
                </div>
              </div>
              <div className="link-play-actions">
                <button className="btn accent" onClick={() => (onClose(), play(linkedVideo, { mode: "listen", expand: true }))}>
                  <Icon name="headphones" size={16} /> Listen
                </button>
                <button className="btn" onClick={() => (onClose(), play(linkedVideo, { mode: "watch", expand: true }))}>
                  <Icon name="video" size={16} /> Watch
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {matchingChannels.length > 0 && (
        <>
          <div className="search-section">Channels</div>
          {matchingChannels.map((c) => (
            <button key={c.id} className="row with-avatar" onClick={() => (onClose(), openChannel(c.id, c.title))}>
              <Avatar id={c.id} title={c.title} size={40} />
              <span className="label">{c.title}</span>
              <span className="chev"><Icon name="right" size={18} /></span>
            </button>
          ))}
        </>
      )}

      {videos.length > 0 && <div className="search-section">Videos</div>}
      {videos.map((v) => (
        <div key={v.id} style={{ display: "flex", alignItems: "flex-start" }}>
          <button className="compact" onClick={() => (onClose(), play(v))}>
            <div className="media"><Frame id={v.id} size="medium" /></div>
            <div style={{ minWidth: 0 }}>
              <div className="t">{v.title}</div>
              <div className="s">{v.channel} · {ago(v.published)}</div>
              {hiddenWhy.has(v.id) && <span className="why"><Icon name="eyeOff" size={13} /> {hiddenWhy.get(v.id)}</span>}
            </div>
          </button>
          <button className="icon-btn" onClick={() => openVideoActions(v, judgments[v.id])} aria-label="More actions"><Icon name="more" size={20} /></button>
        </div>
      ))}

      {q && !pastedVideoId && (
        <button className="row with-icon" onClick={() => (onClose(), navigate("library/channels", { channelQuery: q }))}>
          <span className="lead"><Icon name="plus" /></span>
          <span className="label">Find “{q}” on YouTube<small>Follow a new channel</small></span>
          <span className="chev"><Icon name="right" size={18} /></span>
        </button>
      )}
      {q && !pastedVideoId && !videos.length && !matchingChannels.length && <p className="empty">Nothing in your feed matches “{q}”.</p>}
    </Sheet>
  );
}
