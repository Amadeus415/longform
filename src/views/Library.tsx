import { useMemo, useRef } from "react";
import { refreshFeeds } from "../lib/feed";
import { navigate } from "../lib/nav";
import { exportTextFile, openExternalUrl } from "../lib/native";
import { refreshNews } from "../lib/newsFeed";
import { play } from "../lib/player";
import { dayKey, exportData, importData, updateSettings, useStore } from "../lib/store";
import { pullAndSync, useSyncStatus } from "../lib/sync";
import { toVideo } from "../lib/useFeed";
import { Avatar, Frame, Icon, NewsAvatar, REPO_URL, Segmented, Toggle, ago, span, toast } from "./ui";

/** What you follow and played, your settings, and your data. */
export function Library({
  account,
  serverUrl,
  onSignOut,
  onChangeServer,
}: {
  account?: string;
  serverUrl: string;
  onSignOut?: () => void;
  onChangeServer?: () => void;
}) {
  const settings = useStore((s) => s.settings);
  const channels = useStore((s) => s.channels);
  const newsSources = useStore((s) => s.newsSources);
  const progress = useStore((s) => s.progress);
  const rated = useStore((s) => Object.keys(s.ratings).length);
  const sync = useSyncStatus();
  const backup = useRef<HTMLInputElement>(null);
  const recent = useMemo(() => Object.values(progress).sort((a, b) => b.at - a.at).slice(0, 12), [progress]);

  const synced =
    sync.state === "syncing"
      ? "Syncing…"
      : sync.state === "offline" || sync.state === "error"
        ? sync.error || "Sync paused"
        : sync.lastSyncedAt
          ? `Synced ${ago(new Date(sync.lastSyncedAt).toISOString()).toLowerCase()}`
          : "Tap to sync";

  return (
    <div className="view">
      <header className="large-title"><h1>Library</h1></header>

      {recent.length > 0 && (
        <section>
          <div className="section-head"><h2>Recently played</h2></div>
          <div className="carousel">
            {recent.map((p) => (
              <button key={p.video.id} className="mini-card press" onClick={() => play(toVideo(p))}>
                <div className="media">
                  <Frame id={p.video.id} size="small" />
                  {!p.done && <div className="progress"><span style={{ width: `${(p.t / p.d) * 100}%` }} /></div>}
                </div>
                <div>
                  <div className="t">{p.video.title}</div>
                  <div className="s">{p.done ? "Finished" : `${span(p.d - p.t)} left`}</div>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="narrow">
        <div className="group">
          <button className="row" onClick={() => navigate("library/channels")}>
            <span className="label">Channels<small>{channels.length ? `Following ${channels.length}` : "Follow the channels you trust"}</small></span>
            <span className="stack-avatars">
              {channels.slice(0, 4).map((c) => <Avatar key={c.id} id={c.id} title={c.title} size={28} />)}
            </span>
            <span className="chev"><Icon name="right" size={18} /></span>
          </button>
          <button className="row" onClick={() => navigate("library/sources")}>
            <span className="label">News sources<small>{newsSources.length ? `Following ${newsSources.length}` : "Blogs, newspapers, and Bluesky accounts"}</small></span>
            <span className="stack-avatars">
              {newsSources.slice(0, 4).map((s) => <NewsAvatar key={s.id} id={s.id} title={s.title} size={28} />)}
            </span>
            <span className="chev"><Icon name="right" size={18} /></span>
          </button>
          <button className="row" onClick={() => navigate("algorithm")}>
            <span className="label">Algorithm<small>The rules that decide what you see</small></span>
            <span className="chev"><Icon name="right" size={18} /></span>
          </button>
          <button className="row" onClick={() => navigate("library/ratings")}>
            <span className="label">Ratings<small>{rated ? `${rated} rated` : "Rate videos to improve Discover"}</small></span>
            <span className="chev"><Icon name="right" size={18} /></span>
          </button>
        </div>

        <Week />

        <div className="section-head"><h2>Settings</h2></div>
        <div className="group">
          <div className="row static">
            <span className="label">Play videos as</span>
            <Segmented value={settings.mode} options={[["listen", "Audio"], ["watch", "Video"]]} onChange={(mode) => updateSettings({ mode })} />
          </div>
          <div className="row static">
            <span className="label">Theme</span>
            <Segmented value={settings.theme} options={[["auto", "Auto"], ["light", "Light"], ["dark", "Dark"]]} onChange={(theme) => updateSettings({ theme })} />
          </div>
          <label className="row static">
            <span className="label">Show pictures<small>Turn off for a calm, text-only feed</small></span>
            <Toggle checked={settings.frames} onChange={(frames) => updateSettings({ frames })} label="Show pictures" />
          </label>
          <label className="row static">
            <span className="label">Keep playing when the screen locks<small>Video carries on as audio</small></span>
            <Toggle checked={settings.continueOnLock} onChange={(continueOnLock) => updateSettings({ continueOnLock })} label="Keep playing when the screen locks" />
          </label>
        </div>

        {(account || onChangeServer || onSignOut) && (
          <>
            <div className="section-head"><h2>Account</h2></div>
            <div className="group">
              {account && (
                <button className="row" onClick={() => pullAndSync().then(() => toast("Library synced"))}>
                  <span className="label">{account}<small>{synced}</small></span>
                  <Icon name="refresh" size={18} />
                </button>
              )}
              {onChangeServer && (
                <button className="row" onClick={onChangeServer}>
                  <span className="label">Server<small>{serverUrl.replace(/^https?:\/\//, "")}</small></span>
                  <span className="chev"><Icon name="right" size={18} /></span>
                </button>
              )}
              {onSignOut && <button className="row" onClick={onSignOut}><span className="label">Sign out</span></button>}
            </div>
          </>
        )}

        <div className="section-head"><h2>Backup</h2></div>
        <div className="group">
          <button
            className="row"
            onClick={async () => {
              const mode = await exportTextFile(`longform-${dayKey()}.json`, exportData(), "application/json");
              if (mode === "copied") toast("Backup copied to clipboard");
              else if (mode === "downloaded") toast("Backup exported");
            }}
          >
            <span className="label">Export everything<small>{account ? "A copy you keep, on top of sync" : "Your library only lives on this device"}</small></span>
            <Icon name="upload" size={18} />
          </button>
          <button className="row" onClick={() => backup.current?.click()}>
            <span className="label">Restore from a backup</span>
            <Icon name="download" size={18} />
          </button>
        </div>
        <input
          ref={backup}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            try {
              importData(await file.text());
              refreshFeeds(true);
              refreshNews(true);
              toast("Backup restored");
            } catch (error) {
              toast((error as Error).message || "That file isn’t a Longform backup.");
            }
          }}
        />

        <p className="colophon"><button className="link" onClick={() => openExternalUrl(REPO_URL)}>Longform is open source</button></p>
      </div>
    </div>
  );
}

/** Time spent listening and watching this week, Monday to Sunday. */
function Week() {
  const listened = useStore((s) => s.listened);
  const progress = useStore((s) => s.progress);

  const today = new Date();
  const monday = new Date(today);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return { date: d, seconds: listened[dayKey(d)] ?? 0, isToday: dayKey(d) === dayKey(today), future: d > today };
  });
  const total = days.reduce((sum, d) => sum + d.seconds, 0);
  const everListened = Object.values(listened).some((seconds) => seconds >= 60);
  const peak = Math.max(...days.map((d) => d.seconds), 1);
  const finished = Object.values(progress).filter((p) => p.done && p.at >= monday.getTime()).length;
  const label = (seconds: number) => (seconds < 60 ? "0m" : span(seconds));

  if (!everListened) return null; // nothing to chart yet

  return (
    <section className="week" aria-label="Listening this week">
      <div className="week-head">
        <div>
          <div className="big">{label(total)}</div>
          <div className="cap">Listened this week</div>
        </div>
        <div className="done-count">
          <div className="big">{finished}</div>
          <div className="cap">Finished</div>
        </div>
      </div>
      <div className="bars" role="img" aria-label={days.map((d) => `${d.date.toLocaleDateString(undefined, { weekday: "long" })}: ${label(d.seconds)}`).join(", ")}>
        {days.map((d, i) => (
          <span key={i} title={label(d.seconds)} className={`b${d.seconds < 60 ? " zero" : ""}`} style={{ height: d.seconds < 60 ? 3 : `${Math.max(6, (d.seconds / peak) * 100)}%` }} />
        ))}
        {total < 60 && <span className="bars-empty">Nothing yet this week.</span>}
      </div>
      <div className="days" aria-hidden="true">
        {days.map((d, i) => (
          <span key={i} className={d.isToday ? "today" : ""}>{d.date.toLocaleDateString(undefined, { weekday: "narrow" })}</span>
        ))}
      </div>
    </section>
  );
}
