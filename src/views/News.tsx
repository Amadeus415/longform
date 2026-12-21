import { memo, useEffect, useMemo, useState } from "react";
import { apiMediaUrl } from "../lib/api";
import { NEWS_TOPIC_META, type NewsStory, type NewsTopic } from "../lib/brief";
import { navigate } from "../lib/nav";
import { safeHttpUrl } from "../lib/native";
import { refreshNews, useNewsStatus } from "../lib/newsFeed";
import { NEWS_STARTER_PACKS } from "../lib/newsStarter";
import { addNewsSources, getState, markNewsRead, useStore } from "../lib/store";
import { useNews } from "../lib/useNews";
import { usePullToRefresh } from "./hooks";
import { Icon, NewsAvatar, Sheet, ago } from "./ui";

const PAGE_SIZE = 20;

function resolveNewsImageUrl(story: Pick<NewsStory, "image" | "imageRef">): string | null {
  if (!story.image) return null;
  if (story.image.startsWith("https://cdn.bsky.app/")) return story.image;
  if (story.imageRef) {
    return apiMediaUrl(
      `/api/news/image?source=${encodeURIComponent(story.imageRef.sourceId)}&item=${encodeURIComponent(story.imageRef.itemId)}`,
    );
  }
  return null;
}

/** Today's stories on one page: the biggest first, then one from each source in turn. It ends. */
export function News() {
  const sources = useStore((s) => s.newsSources);
  const feeds = useStore((s) => s.newsFeeds);
  const [readBefore, setReadBefore] = useState(() => getState().newsRead);
  const { hidden, stories: all, readNow } = useNews(readBefore);
  const status = useNewsStatus();
  const [topic, setTopic] = useState<"all" | NewsTopic>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [reading, setReading] = useState<NewsStory | null>(null);

  const refresh = async () => {
    await refreshNews(true);
    setReadBefore(getState().newsRead);
  };
  const pull = usePullToRefresh(refresh);

  const topics = NEWS_TOPIC_META.filter((t) => t.id === "all" || t.id === topic || all.some((s) => s.topic === t.id));
  const stories = topic === "all" ? all : all.filter((s) => s.topic === topic);

  if (!sources.length) return <NewsOnboarding />;

  const loading = status.pending > 0 && !all.length && !hidden.length;
  const left = stories.length - limit;
  const open = (story: NewsStory) => {
    setReading(story);
    markNewsRead(story.items.map((i) => i.id));
  };

  return (
    <div className="view">
      <div className={`pull${pull.spinning ? " spinning" : ""}`} style={{ height: pull.height }} aria-hidden="true">
        <span style={{ transform: `rotate(${pull.height * 3}deg)` }}><Icon name="refresh" size={22} /></span>
      </div>

      <div className="news">
        <header className="large-title">
          <div>
            <h1>Today</h1>
            <p className="subtitle">{new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</p>
          </div>
          <button className="btn" onClick={() => navigate("library/sources")}>Sources</button>
        </header>

        {topics.length > 2 && (
          <div className="chips" role="toolbar" aria-label="Topics">
            {topics.map((t) => (
              <button key={t.id} className={`chip press${topic === t.id ? " on" : ""}`} onClick={() => (setTopic(t.id), setLimit(PAGE_SIZE))} aria-pressed={topic === t.id}>
                {t.label}
              </button>
            ))}
          </div>
        )}

        {loading ? (
          <NewsSkeletons />
        ) : (
          <>
            <ul className="stories">
              {stories.slice(0, limit).map((story, i) => (
                <li key={story.id}>
                  <Story story={story} lead={i === 0} read={story.items.every((it) => it.id in readNow)} onOpen={open} />
                </li>
              ))}
            </ul>
            <footer className="caught-up">
              <span className="check"><Icon name="check" strong /></span>
              <h3>{left > 0 ? "That’s the top of today’s news" : stories.length ? "You’re all caught up" : "Nothing new right now"}</h3>
              {left > 0 && <p><button className="link" onClick={() => setLimit(stories.length)}>Show {left} more</button></p>}
              {hidden.length > 0 && (
                <p><button className="link" onClick={() => navigate("algorithm", { algorithmTab: "news" })}>{hidden.length} hidden by your rules</button></p>
              )}
              <p>{status.pending > 0 ? `Updating ${status.pending} sources…` : <UpdatedAt feeds={feeds} onRefresh={refresh} />}</p>
              {status.failed.length > 0 && <p>Couldn’t reach {status.failed.slice(0, 3).join(", ")}.</p>}
            </footer>
          </>
        )}
      </div>

      {reading && <Reader story={reading} onClose={() => setReading(null)} />}
    </div>
  );
}

const Story = memo(
  function Story({ story, lead, read, onOpen }: { story: NewsStory; lead: boolean; read: boolean; onOpen: (s: NewsStory) => void }) {
    return (
      <button className={`story${lead ? " lead" : ""}${read ? " read" : ""}`} onClick={() => onOpen(story)}>
        <NewsThumb story={story} priority={lead} />
        <span className="story-text">
          <span className="story-title">{story.headline}</span>
          {lead && story.summary && <span className="story-summary">{story.summary}</span>}
          <span className="story-by">
            <NewsAvatar id={story.sources[0].id} title={story.sources[0].title} size={18} />
            <span>
              {story.sources[0].title}
              {story.sources.length > 1 && <b> +{story.sources.length - 1} more</b>} · {ago(story.published)}
            </span>
          </span>
        </span>
      </button>
    );
  },
  (a, b) => a.story === b.story && a.read === b.read && a.lead === b.lead,
);

function NewsThumb({
  story,
  priority = false,
}: {
  story: Pick<NewsStory, "image" | "imageRef">;
  priority?: boolean;
}) {
  const src = resolveNewsImageUrl(story);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setFailed(false);
    setLoaded(false);
  }, [src]);

  if (!src || failed) return null;
  return (
    <span className="news-media">
      <img
        src={src}
        alt=""
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : undefined}
        decoding="async"
        className={loaded ? "loaded" : ""}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
    </span>
  );
}

function Reader({ story, onClose }: { story: NewsStory; onClose: () => void }) {
  const { lead } = story;
  const leadUrl = safeHttpUrl(lead.url);
  const discussionUrl = safeHttpUrl(lead.discussionUrl);
  // One link per source, skipping the main one: it has its own button.
  const others = useMemo(() => {
    const seen = new Set([lead.sourceId]);
    return story.items.filter((it) => safeHttpUrl(it.url) && !seen.has(it.sourceId) && seen.add(it.sourceId));
  }, [story]);

  return (
    <Sheet onClose={onClose} label={story.headline} className="reader">
      <NewsThumb story={story} priority />
      <h2>{story.headline}</h2>
      <div className="story-by">
        <NewsAvatar id={lead.sourceId} title={lead.sourceTitle} size={18} />
        <span>{lead.sourceTitle} · {ago(story.published)}</span>
      </div>
      {story.summary && <p>{story.summary}</p>}
      {lead.quotedText && (
        <blockquote>
          {lead.quotedAuthor && <b>{lead.quotedAuthor}</b>}
          {lead.quotedText}
        </blockquote>
      )}
      <div className="reader-actions">
        {leadUrl && (
          <a className="btn accent press" href={leadUrl} target="_blank" rel="noopener noreferrer">
            {lead.domain ? `Read on ${lead.domain}` : "Read more"} <Icon name="external" size={16} />
          </a>
        )}
        {discussionUrl && (
          <a className="btn press" href={discussionUrl} target="_blank" rel="noopener noreferrer">
            {lead.sourceKind === "hn" ? "Discussion" : "Bluesky post"}
          </a>
        )}
      </div>
      {others.length > 0 && (
        <>
          <h3>Also covered by</h3>
          {others.map((it) => (
            <a key={it.id} className="reader-source" href={safeHttpUrl(it.url)!} target="_blank" rel="noopener noreferrer">
              <NewsAvatar id={it.sourceId} title={it.sourceTitle} size={28} />
              <span><b>{it.sourceTitle}</b>{it.title}</span>
              <Icon name="external" size={16} />
            </a>
          ))}
        </>
      )}
    </Sheet>
  );
}

function NewsOnboarding() {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(["World & Markets", "AI & Engineering"]));
  const chosen = NEWS_STARTER_PACKS.filter((p) => picked.has(p.name));
  const count = new Set(chosen.flatMap((p) => p.sources.map((s) => s.id))).size;

  const toggle = (name: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div className="view">
      <div className="onboarding news-onboarding">
        <h1>Your daily brief, without the scroll trap.</h1>
        <p className="lede">
          The sources you pick, on one page that ends. No ranking for clicks, and rules you control.
        </p>

        {NEWS_STARTER_PACKS.map((pack) => (
          <button
            key={pack.name}
            className={`pack press${picked.has(pack.name) ? " selected" : ""}`}
            onClick={() => toggle(pack.name)}
            aria-pressed={picked.has(pack.name)}
          >
            <span className="name">{pack.name}</span>
            <span className="tick"><Icon name="check" size={16} strong /></span>
            <span className="about">{pack.about}</span>
            <span className="pack-meta">{pack.sources.map((s) => s.title).slice(0, 5).join(" · ")}{pack.sources.length > 5 ? ` +${pack.sources.length - 5}` : ""}</span>
          </button>
        ))}

        <div className="news-onboard-cta">
          <button
            className="btn accent big press"
            disabled={!count}
            onClick={() => {
              addNewsSources(chosen.flatMap((p) => p.sources));
              refreshNews();
            }}
          >
            {count ? `Build my brief from ${count} sources` : "Pick at least one"}
          </button>
          <button className="secondary" onClick={() => navigate("library/sources")}>
            Add my own Bluesky handles, RSS feeds, or OPML
          </button>
        </div>
      </div>
    </div>
  );
}

function UpdatedAt({ feeds, onRefresh }: { feeds: Record<string, { fetchedAt: number }>; onRefresh: () => void }) {
  const times = Object.values(feeds).map((f) => f.fetchedAt).filter((t) => Number.isFinite(t) && t > 0);
  if (!times.length) return null;
  return (
    <>
      Updated {ago(new Date(Math.max(...times)).toISOString()).toLowerCase()} ·{" "}
      <button className="link" onClick={onRefresh}>Refresh</button>
    </>
  );
}

function NewsSkeletons() {
  return (
    <ul className="stories skeleton" aria-label="Loading">
      {[0, 1, 2, 3, 4].map((i) => (
        <li key={i}>
          <div className={`story${i ? "" : " lead"}`}>
            <span className="news-media shimmer" />
            <span className="story-text">
              <span className="line shimmer" />
              <span className="line short shimmer" />
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
