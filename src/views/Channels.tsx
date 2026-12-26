import { useEffect, useRef, useState, type FormEvent } from "react";
import { findChannels, parseSubscriptions, refreshFeeds } from "../lib/feed";
import { intent, openChannel } from "../lib/nav";
import { openExternalUrl } from "../lib/native";
import { STARTER_PACKS } from "../lib/starter";
import { addChannels, unblockChannel, useStore } from "../lib/store";
import { connectYoutube } from "../lib/youtubeImport";
import type { ChannelHit } from "../lib/types";
import { unfollow } from "./actions";
import { Avatar, BackBar, Icon, ago, showActions, toast } from "./ui";

export function Channels({ youtubeConnect }: { youtubeConnect: boolean }) {
  const channels = useStore((s) => s.channels);
  const hiddenChannels = useStore((s) => s.blockedChannels);
  const feeds = useStore((s) => s.feeds);
  const have = new Set(channels.map((c) => c.id));
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ChannelHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [byFile, setByFile] = useState(false);
  const takeout = useRef<HTMLInputElement>(null);

  const add = (list: { id: string; title: string }[]) => {
    const added = addChannels(list);
    toast(added ? `Following ${added === 1 ? list[0].title : `${added} channels`}` : "Already following");
    refreshFeeds();
  };

  const search = async (q: string) => {
    if (!q.trim()) return;
    setBusy(true);
    try {
      const results = await findChannels(q);
      setHits(results);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (intent.channelQuery) {
      setQuery(intent.channelQuery);
      search(intent.channelQuery);
      intent.channelQuery = undefined;
    }
  }, []);

  const sorted = [...channels].sort((a, b) => a.title.localeCompare(b.title));

  return (
    <div className="view">
      <BackBar />
      <header className="large-title">
        <div>
          <h1>Channels</h1>
          <p className="subtitle">{channels.length ? `Following ${channels.length}` : "Follow the channels you trust"}</p>
        </div>
      </header>

      <div className="narrow">
        <form className="page" onSubmit={(e: FormEvent) => (e.preventDefault(), search(query))} style={{ marginTop: 10 }}>
          <label className="field">
            <Icon name="search" size={20} />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, @handle, or YouTube link" enterKeyHint="search" autoCapitalize="off" autoCorrect="off" />
            {busy && <span className="spinner" style={{ width: 18, height: 18, borderWidth: 2, borderColor: "var(--line)", borderTopColor: "var(--text-2)" }} />}
          </label>
        </form>

        {hits && (
          <>
            <div className="section-head"><h2>Results</h2></div>
            {hits.length ? (
              <div className="group">
                {hits.map((hit) => (
                  <div key={hit.id} className="row with-avatar static">
                    {hit.thumbnail ? <span className="avatar" style={{ width: 44, height: 44 }}><img src={hit.thumbnail} alt="" /></span> : <Avatar id={hit.id} title={hit.title} size={44} />}
                    <span className="label">{hit.title}<small>{[hit.handle, hit.subscribers].filter(Boolean).join(" · ")}</small></span>
                    {have.has(hit.id) ? <span className="value">Following</span> : <button className="btn accent" onClick={() => add([{ id: hit.id, title: hit.title }])}>Follow</button>}
                  </div>
                ))}
              </div>
            ) : (
              <p className="empty">No channels found. Try their @handle, or paste a link to one of their videos.</p>
            )}
          </>
        )}

        {channels.length > 0 && (
          <>
            <div className="section-head"><h2>Following</h2></div>
            <div className="group">
              {sorted.map((c) => {
                const newest = feeds[c.id]?.videos[0]?.published;
                return (
                  <div key={c.id} className="row with-avatar static">
                    <button className="row-open" onClick={() => openChannel(c.id, c.title)}>
                      <Avatar id={c.id} title={c.title} size={44} />
                      <span className="label">{c.title || c.id}<small>{newest ? `Latest upload ${ago(newest).toLowerCase()}` : "Loading…"}</small></span>
                    </button>
                    <button
                      className="icon-btn"
                      aria-label={`Options for ${c.title}`}
                      onClick={() =>
                        showActions({
                          title: c.title,
                          actions: [
                            { icon: "external", label: "Open in YouTube", run: () => openExternalUrl(`https://www.youtube.com/channel/${c.id}`) },
                            { icon: "unfollow", label: "Unfollow", danger: true, run: () => unfollow(c.id, c.title) },
                          ],
                        })
                      }
                    >
                      <Icon name="more" size={20} />
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {hiddenChannels.length > 0 && (
          <>
            <div className="section-head"><h2>Hidden from Discover</h2></div>
            <div className="group">
              {hiddenChannels.map((c) => (
                <div key={c.id} className="row with-avatar static">
                  <Avatar id={c.id} title={c.title} size={44} />
                  <span className="label">{c.title}</span>
                  <button className="btn" onClick={() => (unblockChannel(c.id), toast(`${c.title} can appear again`))}>Unhide</button>
                </div>
              ))}
            </div>
          </>
        )}

        {STARTER_PACKS.some((p) => p.channels.some((c) => !have.has(c.id))) && <div className="section-head"><h2>Starter packs</h2></div>}
        <div className="page">
          {STARTER_PACKS.map((pack) => {
            const missing = pack.channels.filter((c) => !have.has(c.id));
            if (!missing.length) return null;
            return (
              <div key={pack.name} className="pack">
                <span className="name">{pack.name}</span>
                <button className="btn accent" onClick={() => add(missing)}>Follow {missing.length}</button>
                <span className="about">{pack.about}</span>
                <span className="stack-avatars">{pack.channels.slice(0, 7).map((c) => <Avatar key={c.id} id={c.id} title={c.title} size={30} />)}</span>
              </div>
            );
          })}
        </div>

        <div className="section-head"><h2>Import from YouTube</h2></div>
        {youtubeConnect && (
          <div className="page">
            <button className="btn accent" onClick={() => connectYoutube()}>Connect YouTube</button>
            <p className="fine-print">Add channels you’ve subscribed to on YouTube. <button className="link" onClick={() => setByFile(true)}>Use a file instead</button></p>
          </div>
        )}
        {(byFile || !youtubeConnect) && (
          <>
            <ol className="steps">
              <li>Open <a href="https://takeout.google.com/" target="_blank" rel="noreferrer">Google Takeout</a>, choose <b>Deselect all</b>, then select <b>YouTube and YouTube Music</b>.</li>
              <li>Under <b>All YouTube data included</b>, keep only <b>subscriptions</b>, then export.</li>
              <li>Choose <b>subscriptions.csv</b> from the download.</li>
            </ol>
            <div className="page" style={{ marginTop: 12 }}>
              <button className="btn" onClick={() => takeout.current?.click()}><Icon name="download" size={18} /> Choose subscriptions.csv</button>
            </div>
          </>
        )}
        <input
          ref={takeout}
          type="file"
          accept=".csv,text/csv,text/plain"
          hidden
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            const found = parseSubscriptions(await file.text());
            if (found.length) add(found);
            else toast("No channels found in that file");
          }}
        />
      </div>
    </div>
  );
}
