import { useMemo, useState } from "react";
import { refreshFeeds } from "../lib/feed";
import { navigate } from "../lib/nav";
import { addChannels, getState, useStore } from "../lib/store";
import type { ImportedChannel } from "../lib/types";
import { closeYoutubeImport, connectYoutube, useYoutubeImport, type ImportError } from "../lib/youtubeImport";
import { Avatar, Icon } from "./ui";

const ERRORS: Record<ImportError, [title: string, text: string]> = {
  cancelled: ["YouTube isn’t connected yet", "Longform needs permission to see your subscriptions. If Google shows a checkbox for YouTube, select it."],
  expired: ["The connection timed out", "Try connecting YouTube again."],
  unavailable: ["This server can’t connect to YouTube", "It isn’t set up here yet. You can still choose channels yourself."],
  failed: ["Couldn’t get your subscriptions", "YouTube didn’t respond. Try again in a moment."],
};

/** Leave without adding anything, back to the page they connected from: Channels once they follow some, else the first screen. */
function leave() {
  if (getState().channels.length) navigate("library/channels");
  closeYoutubeImport();
}

/** What someone sees when they come back from Google: their subscriptions to choose from, or what went wrong. */
export function YoutubeImport() {
  const current = useYoutubeImport();
  if (current.step === "idle") return null;
  if (current.step === "choose") return <Choose found={current.channels} />;
  if (current.step === "error") {
    const [title, text] = ERRORS[current.error];
    return <Message title={title} text={text} retry={current.error !== "unavailable"} />;
  }
  return (
    <div className="lock-screen">
      <div className="lock-card import-loading" role="status">
        <span className="spinner" />
        <p className="lede">Getting your subscriptions…</p>
      </div>
    </div>
  );
}

function Message({ title, text, retry, done = "Back" }: { title: string; text: string; retry?: boolean; done?: string }) {
  return (
    <div className="lock-screen">
      <div className="lock-card">
        <h1>{title}</h1>
        <p className="lede">{text}</p>
        {retry && <button className="btn accent big press" onClick={() => connectYoutube()}>Try again</button>}
        {retry && <button className="btn big press" onClick={() => connectYoutube(true)}>Use another Google account</button>}
        <button className={retry ? "lock-link" : "btn accent big press"} onClick={leave}>{done}</button>
      </div>
    </div>
  );
}

function Choose({ found }: { found: ImportedChannel[] }) {
  const following = useStore((s) => s.channels);
  const fresh = useMemo(() => {
    const have = new Set(following.map((c) => c.id));
    return found.filter((c) => !have.has(c.id));
  }, [found, following]);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");

  if (!found.length) {
    return <Message title="No subscriptions found" text="That account doesn’t follow any channels. Yours may be under another account." retry />;
  }
  if (!fresh.length) {
    return <Message title="You’re up to date" text="You already follow every channel from that account." done="Done" />;
  }

  const chosen = fresh.filter((c) => !skipped.has(c.id));
  const typed = query.trim().toLowerCase();
  const visible = fresh.filter((c) => c.title.toLowerCase().includes(typed));
  const toggle = (id: string) =>
    setSkipped((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const finish = () => {
    addChannels(chosen.map(({ id, title }) => ({ id, title })));
    navigate("feed");
    closeYoutubeImport();
    refreshFeeds();
  };

  return (
    <div className="onboarding">
      <h1>Choose your channels</h1>
      <p className="lede">You’ll see their long videos here, never their Shorts.</p>

      {fresh.length > 10 && (
        <label className="field">
          <Icon name="search" size={20} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a channel" aria-label="Find a channel" autoCapitalize="off" autoCorrect="off" />
        </label>
      )}
      <div className="import-head">
        <span>{chosen.length} of {fresh.length} selected</span>
        <button className="link" onClick={() => setSkipped(chosen.length ? new Set(fresh.map((c) => c.id)) : new Set())}>
          {chosen.length ? "Deselect all" : "Select all"}
        </button>
      </div>

      {visible.length ? (
        <div className="group">
          {visible.map((c) => (
            <button key={c.id} className="row with-avatar" role="checkbox" aria-checked={!skipped.has(c.id)} onClick={() => toggle(c.id)}>
              <Avatar id={c.id} title={c.title} src={c.thumbnail} size={44} />
              <span className="label">{c.title}</span>
              <span className={`tick${skipped.has(c.id) ? "" : " on"}`}><Icon name="check" size={16} strong /></span>
            </button>
          ))}
        </div>
      ) : (
        <p className="empty">No channels match “{query.trim()}”.</p>
      )}

      <div className="cta">
        <div className="cta-inner">
          <button className="btn accent big press" disabled={!chosen.length} onClick={finish}>
            {chosen.length ? `Follow ${chosen.length} ${chosen.length === 1 ? "channel" : "channels"}` : "Choose at least one"}
          </button>
          <button className="secondary" onClick={leave}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
