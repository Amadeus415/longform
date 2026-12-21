import { memo, useEffect, useMemo, useState } from "react";
import { apiMediaUrl } from "../lib/api";
import { NEWS_TOPIC_META, type NewsStory, type NewsTopic } from "../lib/brief";
import { contains } from "../lib/filter";
import { navigate } from "../lib/nav";
import { openExternalUrl, safeHttpUrl } from "../lib/native";
import { refreshNews, useNewsStatus } from "../lib/newsFeed";
import { NEWS_STARTER_PACKS } from "../lib/newsStarter";
import { addNewsSources, markNewsRead, markNewsUnread, removeNewsSource, useStore } from "../lib/store";
import type { NewsItem, NewsSource } from "../lib/types";
import { useNews } from "../lib/useNews";
import { useHideOnScroll, usePullToRefresh } from "./hooks";
import { Icon, NewsAvatar, Sheet, ago, showActions, toast } from "./ui";

const PAGE_SIZE = 18;
const TOPIC_LABEL: Record<NewsTopic, string> = {
  tech: "Tech & AI",
  world: "World",
  business: "Business",
  science: "Science",
};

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

function itemToStory(item: NewsItem): NewsStory {
  const sameText = !item.text || item.text.toLowerCase() === item.title.toLowerCase();
  return {
    id: item.id,
    headline: item.title,
    summary: sameText ? "" : item.text,
    takeaways: [],
    published: item.published,
    topic: "world",
    ...(item.image ? { image: item.image, imageRef: { sourceId: item.sourceId, itemId: item.id } } : {}),
    sources: [{ id: item.sourceId, title: item.sourceTitle }],
    lead: item,
    items: [item],
    isEvent: false,
  };
}

export function News() {
  const sources = useStore((s) => s.newsSources);
  const feeds = useStore((s) => s.newsFeeds);
  const latest = useStore((s) => s.newsHistory[s.newsHistory.length - 1]);
  const { all, shown, hidden, brief, readIds } = useNews();
  const status = useNewsStatus();

  const [topic, setTopic] = useState<"all" | NewsTopic>("all");
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [reading, setReading] = useState<NewsStory | null>(null);
  const [searching, setSearching] = useState(false);
  const [pickingSource, setPickingSource] = useState(false);
  const topbarHidden = useHideOnScroll();
  const pull = usePullToRefresh(() => refreshNews(true));

  const activeSource = useMemo(
    () => (sourceFilter ? sources.find((s) => s.id === sourceFilter) ?? null : null),
    [sources, sourceFilter],
  );

  // Reset pagination whenever the active filter changes.
  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [topic, sourceFilter]);

  // Only show topic tabs that actually have stories (plus "Top").
  const availableTopics = useMemo(() => {
    const present = new Set(brief.stories.map((s) => s.topic));
    return NEWS_TOPIC_META.filter((t) => t.id === "all" || t.id === topic || present.has(t.id));
  }, [brief.stories, topic]);

  const { stories, showingArchiveFallback } = useMemo(() => {
    if (sourceFilter) {
      const filtered = brief.stories.filter((s) => s.sources.some((src) => src.id === sourceFilter));
      if (filtered.length > 0) return { stories: filtered, showingArchiveFallback: false };
      // If a quieter publication (e.g. Quanta, Stratechery) hasn't posted in the active window, show its recent cache gracefully.
      const cached = (feeds[sourceFilter]?.items ?? []).slice(0, 15).map(itemToStory);
      return { stories: cached, showingArchiveFallback: cached.length > 0 };
    }
    if (topic === "all") return { stories: brief.stories, showingArchiveFallback: false };
    return {
      stories: brief.stories.filter((s) => s.topic === topic),
      showingArchiveFallback: false,
    };
  }, [brief.stories, topic, sourceFilter, feeds]);

  const unreadIds = useMemo(() => {
    const ids: string[] = [];
    for (const story of stories) {
      for (const it of story.items) {
        if (!readIds.has(it.id)) ids.push(it.id);
      }
    }
    return ids;
  }, [stories, readIds]);

  if (!sources.length) {
    return <NewsOnboarding />;
  }

  const loading = status.pending > 0 && !shown.length && !hidden.length;
  const visibleStories = stories.slice(0, visibleLimit);
  const hero = visibleStories[0] ?? null;
  const rest = visibleStories.slice(1);
  const hasMore = stories.length > visibleLimit;

  const markReadWithUndo = (ids: string[], label: string) => {
    markNewsRead(ids);
    toast(label, { label: "Undo", run: () => markNewsUnread(ids) });
  };

  const isStoryRead = (story: NewsStory) => story.items.every((it) => readIds.has(it.id));

  const openStoryActions = (story: NewsStory) => {
    const lead = story.lead;
    const allRead = isStoryRead(story);
    const ids = story.items.map((i) => i.id);
    showActions({
      title: story.headline,
      subtitle: `${story.sources.map((s) => s.title).slice(0, 3).join(" · ")} · ${ago(story.published)}`,
      actions: [
        {
          icon: "external",
          label: lead.domain ? `Open on ${lead.domain}` : "Open original",
          run: () => {
            if (!allRead) markNewsRead(ids);
            openExternalUrl(lead.url);
          },
        },
        ...(lead.discussionUrl
          ? [
              {
                icon: "news" as const,
                label: lead.sourceKind === "hn" ? "Open Hacker News thread" : "Open Bluesky post",
                run: () => openExternalUrl(lead.discussionUrl!),
              },
            ]
          : []),
        allRead
          ? { icon: "restore", label: "Mark as unread", run: () => markNewsUnread(ids) }
          : { icon: "done", label: "Mark as read", run: () => markReadWithUndo(ids, "Marked as read") },
        ...(!story.isEvent
          ? [
              {
                icon: "unfollow" as const,
                label: `Unfollow ${lead.sourceTitle}`,
                danger: true,
                run: () => {
                  const removed = sources.find((s) => s.id === lead.sourceId);
                  removeNewsSource(lead.sourceId);
                  if (sourceFilter === lead.sourceId) setSourceFilter(null);
                  if (removed) {
                    toast(`Unfollowed ${removed.title}`, {
                      label: "Undo",
                      run: () => {
                        addNewsSources([removed]);
                        refreshNews();
                      },
                    });
                  }
                },
              },
            ]
          : []),
      ],
    });
  };

  const todayLabel = new Date().toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });

  return (
    <div className="view">
      <header className={`topbar${topbarHidden ? " hidden" : ""}`}>
        <a className="brand" href="#news" onClick={(e) => (e.preventDefault(), window.scrollTo({ top: 0, behavior: "smooth" }))}>
          <img className="brand-mark" src="/icons/icon-192.png" alt="" />
          <span className="brand-word">News</span>
        </a>
        <button className="search-box" onClick={() => setSearching(true)}>
          <Icon name="search" size={18} /> Search today’s stories and sources
        </button>
        <button
          className="rule-pill press"
          onClick={() => navigate("algorithm", { algorithmTab: "news" })}
          aria-label={`News algorithm version ${latest.v}, ${hidden.length} items hidden`}
        >
          <span className="v">v{latest.v}</span>
          <span className="n">{hidden.length} hidden</span>
        </button>
        <button
          className={`icon-btn refresh-btn${status.pending > 0 ? " spinning" : ""}`}
          onClick={() => refreshNews(true)}
          disabled={status.pending > 0}
          aria-label="Refresh news"
          title="Refresh news"
        >
          <Icon name="refresh" size={20} />
        </button>
        <button className="icon-btn" onClick={() => setSearching(true)} aria-label="Search">
          <Icon name="search" />
        </button>
      </header>

      <div className={`pull${pull.spinning ? " spinning" : ""}`} style={{ height: pull.height }} aria-hidden="true">
        <span style={{ transform: `rotate(${pull.height * 3}deg)` }}><Icon name="refresh" size={22} /></span>
      </div>

      <div className="discover-shell">
        <div className="discover-header">
          <div>
            <h1 className="discover-title">{activeSource ? activeSource.title : "Discover"}</h1>
            <p className="discover-date">
              {todayLabel}
              {!activeSource && brief.events.length > 0 ? ` · ${brief.events.length} multi-source ${brief.events.length === 1 ? "story" : "stories"}` : ""}
            </p>
          </div>
          {unreadIds.length > 0 && !showingArchiveFallback && (
            <button
              className="discover-mark-all press"
              onClick={() => markReadWithUndo(unreadIds, `Marked ${unreadIds.length} as read`)}
            >
              <Icon name="checkAll" size={16} />
              <span>Mark read</span>
            </button>
          )}
        </div>

        <div className="topic-bar" role="toolbar" aria-label="Topics and sources">
          {!activeSource &&
            availableTopics.map((t) => (
              <button
                key={t.id}
                className={`topic-pill press${topic === t.id ? " on" : ""}`}
                onClick={() => setTopic(t.id)}
                aria-pressed={topic === t.id}
              >
                {t.label}
              </button>
            ))}

          {activeSource ? (
            <button className="topic-pill on press" onClick={() => setSourceFilter(null)}>
              <NewsAvatar id={activeSource.id} title={activeSource.title} src={activeSource.avatar} size={18} />
              <span>{activeSource.title}</span>
              <Icon name="close" size={14} />
            </button>
          ) : null}

          <button className="topic-pill source-trigger press" onClick={() => setPickingSource(true)}>
            <Icon name="rss" size={14} />
            <span>{activeSource ? "Switch source" : `Sources (${sources.length})`}</span>
          </button>
        </div>

        {showingArchiveFallback && activeSource && (
          <div className="discover-note" role="status">
            Nothing new in your active time window — showing recent posts from {activeSource.title}.
          </div>
        )}

        {loading ? (
          <NewsSkeletons />
        ) : hero ? (
          <>
            <NewsHeroCard
              story={hero}
              isRead={isStoryRead(hero)}
              onOpen={() => setReading(hero)}
              onMore={() => openStoryActions(hero)}
            />

            {rest.length > 0 && (
              <div className="news-grid">
                {rest.map((story) => (
                  <NewsCard
                    key={story.id}
                    story={story}
                    isRead={isStoryRead(story)}
                    onOpen={() => setReading(story)}
                    onMore={() => openStoryActions(story)}
                  />
                ))}
              </div>
            )}

            {hasMore && (
              <div className="more-row">
                <button className="btn press" onClick={() => setVisibleLimit((n) => n + PAGE_SIZE)}>
                  Show more stories ({stories.length - visibleLimit} left)
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="empty">
            <h3>{activeSource ? `No stories from ${activeSource.title}` : "Nothing in this topic right now"}</h3>
            <p>
              {activeSource
                ? "Try pulling to refresh or checking another source."
                : "Everything here is either already read or outside your active news window."}
            </p>
            <button className="btn" onClick={() => (setTopic("all"), setSourceFilter(null))}>
              Show all stories
            </button>
          </div>
        )}

        {!loading && (
          <footer className="caught-up">
            <span className="check"><Icon name="check" strong /></span>
            <h3>You’re all caught up</h3>
            <p>
              {hidden.length ? (
                <button className="link" onClick={() => navigate("algorithm", { algorithmTab: "news" })}>
                  {hidden.length} hidden by news algorithm v{latest.v}
                </button>
              ) : (
                `Everything from your ${sources.length} sources is here.`
              )}
            </p>
            <p>
              {status.pending > 0 ? `Updating ${status.pending} sources…` : <UpdatedAt feeds={feeds} />}
            </p>
            {status.failed.length > 0 && <p>Couldn’t reach {status.failed.slice(0, 3).join(", ")}. Pull down to try again.</p>}
          </footer>
        )}
      </div>

      {reading && (
        <StoryReaderSheet
          story={reading}
          isRead={isStoryRead(reading)}
          onClose={() => setReading(null)}
          onToggleRead={() => {
            const ids = reading.items.map((i) => i.id);
            if (isStoryRead(reading)) markNewsUnread(ids);
            else markNewsRead(ids);
          }}
        />
      )}

      {pickingSource && (
        <SourcesFilterSheet
          sources={sources}
          feeds={feeds}
          shown={shown}
          activeSourceId={sourceFilter}
          onPick={(id) => {
            setSourceFilter(id);
            setPickingSource(false);
          }}
          onManage={() => {
            setPickingSource(false);
            navigate("library/sources");
          }}
          onClose={() => setPickingSource(false)}
        />
      )}

      {searching && (
        <NewsSearchSheet
          all={all}
          hidden={hidden}
          sources={sources}
          onClose={() => setSearching(false)}
          onOpen={(item) => {
            setSearching(false);
            const match = brief.stories.find((s) => s.items.some((i) => i.id === item.id));
            setReading(match ?? itemToStory(item));
          }}
        />
      )}
    </div>
  );
}

function NewsThumb({
  story,
  className = "",
  priority = false,
}: {
  story: Pick<NewsStory, "image" | "imageRef">;
  className?: string;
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
    <div className={`news-media ${className}`}>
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
    </div>
  );
}

function SourceStack({ story }: { story: NewsStory }) {
  const lead = story.sources[0];
  const extra = story.sources.length - 1;
  return (
    <div className="story-sources">
      <span className="story-favicons">
        {story.sources.slice(0, 3).map((src) => (
          <NewsAvatar key={src.id} id={src.id} title={src.title} size={18} />
        ))}
      </span>
      <span className="story-byline">
        <b>{lead?.title}</b>
        {extra > 0 ? ` +${extra}` : ""}
        <span> · {ago(story.published)}</span>
      </span>
    </div>
  );
}

const NewsHeroCard = memo(function NewsHeroCard({
  story,
  isRead,
  onOpen,
  onMore,
}: {
  story: NewsStory;
  isRead: boolean;
  onOpen: () => void;
  onMore: () => void;
}) {
  const hasImg = Boolean(resolveNewsImageUrl(story));
  return (
    <article className={`news-hero${hasImg ? " has-media" : ""}${isRead ? " is-read" : ""}`}>
      <button className="news-hero-hit" onClick={onOpen}>
        {hasImg && <NewsThumb story={story} className="hero-media" priority />}
        <div className="news-hero-copy">
          <div className="story-kicker">
            {story.isEvent ? (
              <span className="story-badge">{story.sources.length} sources</span>
            ) : null}
            <span className="story-topic">{TOPIC_LABEL[story.topic]}</span>
          </div>
          <h2 className="news-hero-headline">{story.headline}</h2>
          {story.summary && <p className="news-hero-summary">{story.summary}</p>}
        </div>
      </button>
      <div className="story-footer">
        <SourceStack story={story} />
        <button className="icon-btn story-more" onClick={onMore} aria-label="More actions">
          <Icon name="more" size={18} />
        </button>
      </div>
    </article>
  );
});

const NewsCard = memo(function NewsCard({
  story,
  isRead,
  onOpen,
  onMore,
}: {
  story: NewsStory;
  isRead: boolean;
  onOpen: () => void;
  onMore: () => void;
}) {
  const hasImg = Boolean(resolveNewsImageUrl(story));
  return (
    <article className={`news-card${hasImg ? " has-media" : " text-card"}${isRead ? " is-read" : ""}`}>
      <button className="news-card-hit" onClick={onOpen}>
        {hasImg && <NewsThumb story={story} className="card-media" />}
        <div className="news-card-copy">
          <div className="story-kicker">
            {story.isEvent && <span className="story-badge">{story.sources.length} sources</span>}
            <span className="story-topic">{TOPIC_LABEL[story.topic]}</span>
          </div>
          <h3 className="news-card-headline">{story.headline}</h3>
          {story.summary && <p className="news-card-summary">{story.summary}</p>}
        </div>
      </button>
      <div className="story-footer">
        <SourceStack story={story} />
        <button className="icon-btn story-more" onClick={onMore} aria-label="More actions">
          <Icon name="more" size={18} />
        </button>
      </div>
    </article>
  );
});

function StoryReaderSheet({
  story,
  isRead,
  onClose,
  onToggleRead,
}: {
  story: NewsStory;
  isRead: boolean;
  onClose: () => void;
  onToggleRead: () => void;
}) {
  const lead = story.lead;
  const allIds = story.items.map((i) => i.id);
  const leadUrl = safeHttpUrl(lead.url);
  const discussionUrl = safeHttpUrl(lead.discussionUrl);
  const formattedTime = new Date(story.published).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  // Deduplicate source citations by sourceId while keeping distinct links if one source posted twice.
  const citations = useMemo(() => {
    const seen = new Set<string>();
    return story.items.filter((it) => {
      const key = `${it.sourceId}:${it.url}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [story.items]);

  return (
    <Sheet onClose={onClose} label={story.headline} className="reader-sheet">
      <div className="reader-body">
        <NewsThumb story={story} className="reader-media" priority />

        <div className="reader-kicker">
          <span className="story-topic">{TOPIC_LABEL[story.topic]}</span>
          <span>·</span>
          <span>{formattedTime}</span>
          {story.isEvent && (
            <>
              <span>·</span>
              <span className="story-badge">{story.sources.length} sources</span>
            </>
          )}
        </div>

        <h2 className="reader-title">{story.headline}</h2>

        <div className="citation-rail" aria-label="Sources">
          {citations.map((item) => {
            const href = safeHttpUrl(item.url);
            return href ? (
              <a
                key={item.id}
                className="citation-card press"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => !isRead && markNewsRead(allIds)}
              >
                <NewsAvatar id={item.sourceId} title={item.sourceTitle} size={20} />
                <span className="citation-text">
                  <b>{item.sourceTitle}</b>
                  <small>{item.domain ?? "Open article"}</small>
                </span>
                <Icon name="external" size={14} />
              </a>
            ) : null;
          })}
        </div>

        {story.summary && <p className="reader-text">{story.summary}</p>}

        {story.takeaways.length > 0 && (
          <div className="reader-highlights">
            <div className="reader-section-label">Across sources</div>
            <ul className="reader-bullets">
              {story.takeaways.map((line) => {
                const idx = line.indexOf(": ");
                return (
                  <li key={line}>
                    {idx > 0 ? (
                      <>
                        <b>{line.slice(0, idx)}</b>: {line.slice(idx + 2)}
                      </>
                    ) : (
                      line
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {lead.quotedText && (
          <blockquote className="reader-quote">
            {lead.quotedAuthor && <div className="reader-quote-by">{lead.quotedAuthor}</div>}
            <p>{lead.quotedText}</p>
          </blockquote>
        )}

        <div className="reader-actions">
          {leadUrl && (
            <a
              className="btn accent press"
              href={leadUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => !isRead && markNewsRead(allIds)}
            >
              <Icon name="external" size={16} />
              {lead.domain ? `Read on ${lead.domain}` : "Open original"}
            </a>
          )}
          {discussionUrl && (
            <a className="btn press" href={discussionUrl} target="_blank" rel="noopener noreferrer">
              {lead.sourceKind === "hn" ? "HN thread" : "Bluesky post"}
            </a>
          )}
          <button
            className="btn press"
            onClick={() => {
              onToggleRead();
              onClose();
            }}
          >
            <Icon name={isRead ? "restore" : "done"} size={16} />
            {isRead ? "Mark unread" : "Mark read"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

function SourcesFilterSheet({
  sources,
  feeds,
  shown,
  activeSourceId,
  onPick,
  onManage,
  onClose,
}: {
  sources: NewsSource[];
  feeds: Record<string, { items: NewsItem[] }>;
  shown: NewsItem[];
  activeSourceId: string | null;
  onPick: (id: string | null) => void;
  onManage: () => void;
  onClose: () => void;
}) {
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of shown) map.set(item.sourceId, (map.get(item.sourceId) ?? 0) + 1);
    return map;
  }, [shown]);

  const sorted = useMemo(
    () =>
      [...sources].sort((a, b) => {
        const diff = (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0);
        if (diff !== 0) return diff;
        const tA = Date.parse(feeds[a.id]?.items[0]?.published ?? "") || 0;
        const tB = Date.parse(feeds[b.id]?.items[0]?.published ?? "") || 0;
        return tB - tA;
      }),
    [sources, counts, feeds],
  );

  return (
    <Sheet onClose={onClose} label="Filter by source">
      <div className="sheet-title">
        <h2>Sources</h2>
        <button className="btn" onClick={onManage}>
          <Icon name="plus" size={16} /> Manage
        </button>
      </div>
      <div className="group">
        <button className="row" onClick={() => onPick(null)}>
          <span className="label">All sources<small>{shown.length} stories in today’s brief</small></span>
          {activeSourceId === null && <Icon name="check" size={18} strong />}
        </button>
        {sorted.map((s) => {
          const count = counts.get(s.id) ?? 0;
          const newest = feeds[s.id]?.items[0]?.published;
          return (
            <button key={s.id} className="row with-avatar" onClick={() => onPick(s.id)}>
              <NewsAvatar id={s.id} title={s.title} src={s.avatar} size={36} />
              <span className="label">
                {s.title}
                <small>
                  {count > 0
                    ? `${count} in brief`
                    : newest
                      ? `Latest ${ago(newest).toLowerCase()}`
                      : "No recent posts"}
                </small>
              </span>
              {activeSourceId === s.id && <Icon name="check" size={18} strong />}
            </button>
          );
        })}
      </div>
    </Sheet>
  );
}

function NewsSearchSheet({
  all,
  hidden,
  sources,
  onClose,
  onOpen,
}: {
  all: NewsItem[];
  hidden: { item: NewsItem; reason: string }[];
  sources: NewsSource[];
  onClose: () => void;
  onOpen: (item: NewsItem) => void;
}) {
  const [query, setQuery] = useState("");
  const hiddenWhy = useMemo(() => new Map(hidden.map((h) => [h.item.id, h.reason])), [hidden]);
  const q = query.trim();

  const matches = useMemo(() => {
    if (!q) return [];
    const words = q.split(/\s+/);
    const seen = new Set<string>();
    return all
      .filter((i) => words.every((w) => contains(`${i.title} ${i.text} ${i.sourceTitle}`, `${w}*`)) && !seen.has(i.id) && seen.add(i.id))
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
      .slice(0, 40);
  }, [all, q]);
  const matchingSources = q ? sources.filter((s) => contains(`${s.title} ${s.handle ?? ""}`, `${q}*`)) : [];

  return (
    <Sheet onClose={onClose} label="Search news" full>
      <div className="search-head">
        <label className="field">
          <Icon name="search" size={20} />
          <input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search today’s stories, posts, and sources"
            enterKeyHint="search"
            autoCorrect="off"
          />
        </label>
        <button className="cancel" onClick={onClose}>Cancel</button>
      </div>

      {matchingSources.length > 0 && (
        <>
          <div className="search-section">Sources</div>
          {matchingSources.map((s) => (
            <div key={s.id} className="row with-avatar static">
              <NewsAvatar id={s.id} title={s.title} src={s.avatar} size={40} />
              <span className="label">{s.title}{s.handle && <small>{s.handle}</small>}</span>
            </div>
          ))}
        </>
      )}

      {matches.length > 0 && <div className="search-section">Stories & articles</div>}
      {matches.map((item) => (
        <button key={item.id} className="compact news-compact" onClick={() => onOpen(item)}>
          <NewsAvatar id={item.sourceId} title={item.sourceTitle} size={34} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="t">{item.title}</div>
            <div className="s">{item.sourceTitle} · {ago(item.published)}</div>
            {hiddenWhy.has(item.id) && <span className="why"><Icon name="eyeOff" size={13} /> {hiddenWhy.get(item.id)}</span>}
          </div>
        </button>
      ))}

      {q && (
        <button className="row with-icon" onClick={() => (onClose(), navigate("library/sources", { sourceQuery: q }))}>
          <span className="lead"><Icon name="plus" /></span>
          <span className="label">Find “{q}” on Bluesky or RSS<small>Follow a new news source</small></span>
          <span className="chev"><Icon name="right" size={18} /></span>
        </button>
      )}
      {q && !matches.length && !matchingSources.length && <p className="empty">Nothing in your brief matches “{q}”.</p>}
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
          Zero API keys. Public Bluesky accounts, RSS feeds, and Hacker News — grouped into multi-source stories and filtered by rules you control.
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

function UpdatedAt({ feeds }: { feeds: Record<string, { fetchedAt: number }> }) {
  const times = Object.values(feeds).map((f) => f.fetchedAt).filter((t) => Number.isFinite(t) && t > 0);
  if (!times.length) return null;
  return (
    <>
      Updated {ago(new Date(Math.max(...times)).toISOString()).toLowerCase()} ·{" "}
      <button className="link" onClick={() => refreshNews(true)}>Refresh</button>
    </>
  );
}

function NewsSkeletons() {
  return (
    <div className="skeleton" aria-label="Loading">
      <div className="news-hero has-media">
        <div className="news-hero-hit">
          <div className="news-media hero-media shimmer" />
          <div className="news-hero-copy">
            <div className="line short shimmer" />
            <div className="line shimmer" style={{ height: 22 }} />
            <div className="line shimmer" style={{ width: "80%" }} />
            <div className="line short shimmer" />
          </div>
        </div>
      </div>
      <div className="news-grid" style={{ marginTop: 16 }}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="news-card has-media">
            <div className="news-card-hit">
              <div className="news-media card-media shimmer" />
              <div className="news-card-copy">
                <div className="line short shimmer" />
                <div className="line shimmer" />
                <div className="line shimmer" style={{ width: "70%" }} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
