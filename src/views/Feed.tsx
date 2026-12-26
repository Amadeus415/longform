import { lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { refreshDiscover, useDiscoverStatus } from "../lib/discover";
import { refreshFeeds, useFeedStatus } from "../lib/feed";
import { navigate, openChannel } from "../lib/nav";
import { clock } from "../lib/filter";
import { getPlayer, play, usePlayer, warm } from "../lib/player";
import { commitRules, currentRules, dayKey, useStore } from "../lib/store";
import type { LlmJudgment, Video } from "../lib/types";
import { toVideo, useFeed } from "../lib/useFeed";
import { openVideoActions } from "./actions";
import { useHideOnScroll, usePullToRefresh } from "./hooks";
import { Avatar, Frame, Icon, ago, span, toast } from "./ui";

const Search = lazy(() => import("./Search").then((m) => ({ default: m.Search })));

type Filter = "all" | "discover" | "concise" | "short" | "mid" | "long";
const LENGTHS: [Filter, string, (s: number) => boolean][] = [
  ["concise", "Under 20m", (s) => s < 1200],
  ["short", "20–60m", (s) => s >= 1200 && s < 3600],
  ["mid", "1–2 hr", (s) => s >= 3600 && s < 7200],
  ["long", "2 hr+", (s) => s >= 7200],
];
// Remembered while the app is open, so coming back from a channel lands on the same list and scroll position.
let lastFilter: Filter = "all";
const NEW_FOR = 3 * 86_400_000;

export function Feed() {
  const channels = useStore((s) => s.channels);
  const feeds = useStore((s) => s.feeds);
  const mode = useStore((s) => s.settings.mode);
  const frames = useStore((s) => s.settings.frames);
  const listenedToday = useStore((s) => s.listened[dayKey()] ?? 0);
  const { shown, shownFollowing, shownDiscover, hidden, pending, continuing, progress, rules, discover, judgments } = useFeed();
  const status = useFeedStatus();
  const discoverStatus = useDiscoverStatus();
  const nowPlaying = usePlayer((p) => (p.playing && p.video ? p.video.id : null));
  const [picked, setPicked] = useState<Filter>(lastFilter);
  const [searching, setSearching] = useState(false);
  const [budgetDismissed, setBudgetDismissed] = useState(false);
  // Whatever is already waiting in the mini-player doesn't need a second card. Fixed on arrival, so the row never jumps under your thumb.
  const [inPlayer] = useState(() => getPlayer().video?.id);
  const topbarHidden = useHideOnScroll();

  const filter = picked === "discover" && !rules.discoverEnabled ? "all" : picked;
  useEffect(() => void (lastFilter = filter), [filter]);

  // Refreshing only checks the channels you follow. Discover stays one calm edition a day.
  const refresh = () => refreshFeeds(true);
  const pull = usePullToRefresh(refresh);

  const budgetReached = !budgetDismissed && rules.dailyBudgetMinutes > 0 && listenedToday >= rules.dailyBudgetMinutes * 60;

  // Channels ordered by their newest upload; a quiet dot marks unplayed uploads from the last three days.
  const rail = useMemo(() => {
    const newest = (id: string) => Date.parse(feeds[id]?.videos[0]?.published ?? "") || 0;
    const fresh = new Set(
      shownFollowing.filter((v) => Date.now() - Date.parse(v.published) < NEW_FOR && !progress[v.id]).map((v) => v.channelId),
    );
    return [...channels].sort((a, b) => newest(b.id) - newest(a.id)).map((c) => ({ ...c, fresh: fresh.has(c.id) }));
  }, [channels, feeds, shownFollowing, progress]);

  const resume = filter === "all" ? continuing.filter((p) => p.video.id !== inPlayer) : [];
  const resuming = new Set(resume.map((p) => p.video.id));
  const fits = LENGTHS.find(([key]) => key === filter)?.[2];
  const list = fits
    ? shown.filter((v) => v.seconds !== null && fits(v.seconds))
    : filter === "discover"
      ? shownDiscover
      : shown.filter((v) => !resuming.has(v.id));
  // Only offer filters that have something behind them.
  const chips: [Filter, string][] = [
    ["all", "All"],
    ...(rules.discoverEnabled ? [["discover", "Discover"] as [Filter, string]] : []),
    ...LENGTHS.filter(([key, , test]) => key === filter || shown.some((v) => v.seconds !== null && test(v.seconds))).map(
      ([key, label]) => [key, label] as [Filter, string],
    ),
  ];

  const pick = (next: Filter) => {
    setPicked(next);
    if (next === "discover" && !discover?.videos.length && !discoverStatus.loading) refreshDiscover(false);
  };

  // Look up audio for the most likely next plays, so pressing play is instant.
  const likely = [resume[0]?.video.id, list[0]?.id].filter(Boolean).join();
  useEffect(() => {
    if (mode !== "listen") return;
    const timer = setTimeout(() => likely.split(",").filter(Boolean).forEach(warm), 1500);
    return () => clearTimeout(timer);
  }, [likely, mode]);

  // Channels we have never loaded, as after bringing over a long list of subscriptions.
  const unloaded = status.pending > 0 ? channels.filter((c) => !feeds[c.id]).length : 0;
  const loading =
    filter === "discover" ? discoverStatus.loading && !shownDiscover.length : status.pending > 0 && !shown.length && !hidden.length;

  return (
    <div className="view">
      <header className={`topbar${topbarHidden ? " hidden" : ""}`}>
        <a className="brand" href="#" onClick={(e) => (e.preventDefault(), window.scrollTo({ top: 0, behavior: "smooth" }))}>
          <img className="brand-mark" src="/icons/icon-192.png" alt="" />
          <span className="brand-word">Longform</span>
        </a>
        <button className="search-box" onClick={() => setSearching(true)}>
          <Icon name="search" size={18} /> Search, or paste a YouTube link
        </button>
        <button className="icon-btn search-btn" onClick={() => setSearching(true)} aria-label="Search">
          <Icon name="search" />
        </button>
      </header>

      <div className={`pull${pull.spinning ? " spinning" : ""}`} style={{ height: pull.height }} aria-hidden="true">
        <span style={{ transform: `rotate(${pull.height * 3}deg)` }}><Icon name="refresh" size={22} /></span>
      </div>

      <div className="rail-row" role="toolbar" aria-label="Channels">
        {rail.map((c) => (
          <button key={c.id} className="rail-item press" onClick={() => openChannel(c.id, c.title)}>
            <span className="pic">
              <Avatar id={c.id} title={c.title} size={56} />
              {c.fresh && <span className="new" aria-label="New episodes" />}
            </span>
            <span className="name">{c.title.replace(/^the\s+/i, "")}</span>
          </button>
        ))}
      </div>

      {chips.length > 1 && (
        <div className="chips" role="toolbar" aria-label="Filter">
          {chips.map(([key, label]) => (
            <button key={key} className={`chip press${filter === key ? " on" : ""}`} onClick={() => pick(key)} aria-pressed={filter === key}>
              {label}
            </button>
          ))}
        </div>
      )}

      {unloaded > 0 && filter !== "discover" && (
        <div className="notice" role="status">
          <span>Loading your channels… {channels.length - unloaded} of {channels.length}</span>
        </div>
      )}

      {budgetReached && (
        <div className="notice" role="status">
          <span>You’ve reached your {span(rules.dailyBudgetMinutes * 60)} for today. A good place to stop.</span>
          <button className="link" onClick={() => setBudgetDismissed(true)}>Keep going</button>
        </div>
      )}

      {resume.length > 0 && (
        <section>
          <div className="section-head"><h2>Continue</h2></div>
          <div className="carousel">
            {resume.map((p) => (
              <button key={p.video.id} className="mini-card press" onClick={() => play(toVideo(p))}>
                <div className="media">
                  <Frame id={p.video.id} size="small" />
                  <div className="progress"><span style={{ width: `${(p.t / p.d) * 100}%` }} /></div>
                </div>
                <div>
                  <div className="t">{p.video.title}</div>
                  <div className="s">{span(p.d - p.t)} left</div>
                </div>
              </button>
            ))}
          </div>
          <div className="section-head"><h2>Latest</h2></div>
        </section>
      )}

      {loading ? (
        <Skeletons />
      ) : list.length ? (
        <ul className="feed-list">
          {list.map((video, idx) => (
            <li key={video.id}>
              <Card
                video={video}
                progress={progress[video.id]}
                judgment={judgments[video.id]}
                now={nowPlaying === video.id}
                frames={frames}
                priority={idx < 3}
              />
            </li>
          ))}
        </ul>
      ) : filter === "discover" ? (
        <DiscoverEmpty waiting={pending.length} hasEdition={Boolean(discover?.videos.length)} />
      ) : null}

      {!loading && (filter === "discover" ? list.length > 0 : !unloaded) && (
        <footer className="caught-up">
          <span className="check"><Icon name="check" strong /></span>
          <h3>{filter === "discover" ? "That’s today’s Discover" : "You’re all caught up"}</h3>
          <p>
            {filter === "discover" ? (
              "New picks arrive tomorrow."
            ) : hidden.length ? (
              <button className="link" onClick={() => navigate("algorithm")}>{hidden.length} hidden by your rules</button>
            ) : (
              `Everything from your ${channels.length} channels is here.`
            )}
          </p>
          <p>
            {status.pending > 0
              ? `Updating ${status.pending} channels…`
              : discoverStatus.loading || discoverStatus.judging
                ? "Choosing today’s Discover picks…"
                : <UpdatedAt feeds={feeds} onRefresh={refresh} />}
          </p>
          {status.failed.length > 0 && <p>Couldn’t reach {status.failed.slice(0, 3).join(", ")}{status.failed.length > 3 && ` and ${status.failed.length - 3} more`}.</p>}
        </footer>
      )}

      {searching && (
        <Suspense fallback={null}>
          <Search onClose={() => setSearching(false)} />
        </Suspense>
      )}
    </div>
  );
}

/** Says why Discover has nothing to show, and offers the one thing that would help. */
function DiscoverEmpty({ waiting, hasEdition }: { waiting: number; hasEdition: boolean }) {
  const status = useDiscoverStatus();
  const settings = <button className="btn" onClick={() => navigate("algorithm")}>Open Algorithm</button>;
  const skipJudge = () => {
    const before = currentRules();
    commitRules({ ...before, llm: { ...before.llm, enabled: false } });
    toast("AI judge turned off", { label: "Undo", run: () => commitRules(before) });
  };
  const [title, text, action] =
    waiting > 0 && status.judgeAvailable === false
      ? [
          "Discover works best with an AI judge",
          "This server has no GEMINI_API_KEY to score videos with. You can still get picks, checked only by your rules and the clickbait guard.",
          <button className="btn accent" onClick={skipJudge}>Show picks without AI</button>,
        ]
      : waiting > 0 && status.judgeError && !status.judging
        ? ["Discover is waiting for the AI judge", status.judgeError, settings]
        : waiting > 0
          ? ["Choosing today’s picks", `Checking ${waiting} videos so only the good ones reach you.`, null]
          : hasEdition
            ? ["You’re done with today’s Discover", "New picks arrive tomorrow.", null]
            : [
                "No recommendations yet",
                status.error ?? "Discover finds videos like the ones you follow, play, and rate highly.",
                <button className="btn accent" onClick={() => refreshDiscover(false)}>Find videos</button>,
              ];
  return (
    <div className="empty">
      <h3>{title}</h3>
      <p>{text}</p>
      {action}
    </div>
  );
}

const Card = memo(function Card({
  video,
  progress,
  judgment,
  now,
  frames,
  priority,
}: {
  video: Video;
  progress?: { t: number; d: number; done?: boolean };
  judgment?: LlmJudgment;
  now: boolean;
  frames: boolean;
  priority?: boolean;
}) {
  const fraction = progress && !progress.done ? progress.t / progress.d : 0;
  const left = fraction > 0.01 ? `${span(progress!.d - progress!.t)} left` : null;
  // Only recommendations need to explain themselves; you chose everything else.
  const why = video.source === "discover" && [video.recommendedReason ?? "Discover", judgment && `AI ${judgment.score}/10`].filter(Boolean).join(" · ");
  return (
    <article className={`card${progress?.done ? " played" : ""}${now ? " now" : ""}${frames ? "" : " text-only"}`}>
      {frames && (
        <button className="card-media press" onClick={() => play(video)} aria-label={`Play ${video.title}`}>
          <div className="media">
            <Frame id={video.id} priority={priority} />
            <div className="shade" />
            {progress?.done ? (
              <span className="badge done"><Icon name="check" size={13} strong /> Played</span>
            ) : video.seconds ? (
              <span className="badge">{clock(video.seconds)}</span>
            ) : null}
            {fraction > 0 && <div className="progress"><span style={{ width: `${fraction * 100}%` }} /></div>}
          </div>
        </button>
      )}
      <div className="meta-row">
        <ChannelLink video={video} className="avatar-link" hidden>
          <Avatar id={video.channelId} title={video.channel} size={36} />
        </ChannelLink>
        <div className="text">
          <button className="text-trigger" onClick={() => play(video)} tabIndex={frames ? -1 : undefined}>
            <span className="title">{video.title}</span>
          </button>
          <div className="sub">
            {now && <span className="playing">Playing · </span>}
            <ChannelLink video={video} className="channel-link">{video.channel}</ChannelLink>{video.published && ` · ${ago(video.published)}`}
            {!frames && video.seconds ? ` · ${span(video.seconds)}` : ""}
            {left && <> · <span className="left">{left}</span></>}
          </div>
          {why && <div className="why-line"><Icon name="spark" size={13} /><span>{why}</span></div>}
        </div>
        <button className="icon-btn more" onClick={() => openVideoActions(video, judgment)} aria-label="More actions">
          <Icon name="more" size={20} />
        </button>
      </div>
    </article>
  );
});

/** Opens the channel behind a video. `hidden` skips it for keyboards and screen readers, where the name link next to it does the job. */
function ChannelLink({ video, className, hidden, children }: { video: Video; className: string; hidden?: boolean; children: ReactNode }) {
  if (!video.channelId) return <>{children}</>;
  return (
    <button className={className} onClick={() => openChannel(video.channelId, video.channel)} tabIndex={hidden ? -1 : undefined} aria-hidden={hidden}>
      {children}
    </button>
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

function Skeletons() {
  return (
    <ul className="feed-list skeleton" aria-label="Loading">
      {[0, 1, 2].map((i) => (
        <li key={i} className="card">
          <div className="media shimmer" />
          <div className="meta-row">
            <span className="avatar shimmer" style={{ width: 36, height: 36 }} />
            <div className="text">
              <div className="line shimmer" />
              <div className="line short shimmer" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
