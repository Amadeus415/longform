import { useState } from "react";
import { refreshFeeds } from "../lib/feed";
import { navigate } from "../lib/nav";
import { STARTER_PACKS } from "../lib/starter";
import { addChannels } from "../lib/store";
import { connectYoutube } from "../lib/youtubeImport";
import { Avatar, Icon } from "./ui";

/** The first screen of an empty library: connect YouTube, or pick topics. Without Google set up, just the topics. */
export function Onboarding({ youtubeConnect, account, onSignOut }: { youtubeConnect: boolean; account?: string; onSignOut?: () => void }) {
  const [topics, setTopics] = useState(!youtubeConnect);
  if (topics) return <Topics onBack={youtubeConnect ? () => setTopics(false) : undefined} />;
  return (
    <div className="lock-screen">
      <div className="lock-card">
        <img className="appicon" src="/icons/icon-512.png" alt="" />
        <h1>Add your channels</h1>
        <p className="lede">Connect YouTube and choose which subscriptions to follow here.</p>
        <button className="btn accent big press" onClick={() => connectYoutube()}>Connect YouTube</button>
        <button className="btn big press" onClick={() => setTopics(true)}>Choose topics instead</button>
        <p className="fine-print">Read-only. Longform copies your subscription list once and doesn’t keep access.</p>
        {account && onSignOut && (
          <p className="fine-print">Signed in as {account}. <button className="link" onClick={onSignOut}>Sign out</button></p>
        )}
      </div>
    </div>
  );
}

function Topics({ onBack }: { onBack?: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set(["Podcasts"]));
  const chosen = STARTER_PACKS.filter((p) => picked.has(p.name));
  const count = new Set(chosen.flatMap((p) => p.channels.map((c) => c.id))).size;

  const toggle = (name: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div className="onboarding">
      {onBack ? (
        <button className="btn-back" onClick={onBack}><Icon name="left" size={22} /> Back</button>
      ) : (
        <img className="appicon" src="/icons/icon-512.png" alt="" />
      )}
      <h1>{onBack ? "Choose topics" : "Your YouTube, long-form only."}</h1>
      <p className="lede">
        {onBack
          ? "Each one follows a few good channels. You can change them any time."
          : "No Shorts and no clickbait. Just the channels you choose, filtered by rules you can read and change. What do you want to learn?"}
      </p>

      {STARTER_PACKS.map((pack) => (
        <button key={pack.name} className={`pack press${picked.has(pack.name) ? " selected" : ""}`} onClick={() => toggle(pack.name)} aria-pressed={picked.has(pack.name)}>
          <span className="name">{pack.name}</span>
          <span className="tick"><Icon name="check" size={16} strong /></span>
          <span className="about">{pack.about}</span>
          <span className="stack-avatars">{pack.channels.slice(0, 7).map((c) => <Avatar key={c.id} id={c.id} title={c.title} size={30} />)}</span>
        </button>
      ))}

      <div className="cta">
        <div className="cta-inner">
          <button
            className="btn accent big press"
            disabled={!count}
            onClick={() => {
              addChannels(chosen.flatMap((p) => p.channels));
              refreshFeeds();
            }}
          >
            {count ? `Follow ${count} channels` : "Choose at least one"}
          </button>
          <button className="secondary" onClick={() => navigate("library/channels")}>
            {onBack ? "Search for channels" : "Search for channels or import from YouTube"}
          </button>
        </div>
      </div>
    </div>
  );
}
