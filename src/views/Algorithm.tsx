import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { refreshDiscover, refreshDiscoverStatus, useDiscoverStatus } from "../lib/discover";
import { DEFAULT_LLM_PROMPT, DEFAULT_RULES, isDefaultPrompt, type LlmJudgeRules, type RuleKey, type Rules } from "../lib/filter";
import { intent } from "../lib/nav";
import { openExternalUrl } from "../lib/native";
import { DEFAULT_NEWS_RULES, type NewsRuleKey, type NewsRules } from "../lib/newsFilter";
import { play } from "../lib/player";
import { commitNewsRules, commitRules, useStore } from "../lib/store";
import { useFeed } from "../lib/useFeed";
import { useNews } from "../lib/useNews";
import { BackBar, Frame, Icon, NewsAvatar, REPO_URL, Segmented, Sheet, Toggle, ago, toast } from "./ui";

/** Every rule that decides what you see. A change applies right away, and History can undo any of them. */
export function Algorithm() {
  const [tab, setTab] = useState(intent.algorithmTab ?? "videos");
  return (
    <div className="view">
      <BackBar />
      <div className="narrow">
        <header className="large-title">
          <div>
            <h1>Algorithm</h1>
            <p className="subtitle">Changes apply right away.</p>
          </div>
          <Segmented value={tab} options={[["videos", "Videos"], ["news", "News"]]} onChange={setTab} />
        </header>
        {tab === "news" ? <NewsAlgorithm /> : <VideoAlgorithm />}
      </div>
    </div>
  );
}

// ---------- videos ----------

const REASONS: Record<RuleKey, string> = {
  llm: "AI judge",
  pending: "Waiting for AI",
  minMinutes: "Too short",
  maxMinutes: "Too long",
  maxAgeDays: "Too old",
  channelCap: "Channel limit",
  discoverCap: "Discover limit",
  hideWords: "Words",
  allowWords: "Words",
  blockedChannel: "Hidden channels",
  hideFinished: "Finished",
};

const minutes = (off: string, ...values: number[]): Option[] => [
  [0, off],
  ...values.map((m): Option => [m, m % 60 ? `${m} min` : `${m / 60} hr`]),
];

function VideoAlgorithm() {
  const { rules, shownFollowing, shownDiscover, hidden, pending } = useFeed();
  const history = useStore((s) => s.history);
  const status = useDiscoverStatus();
  const { llm } = rules;
  const edit = (patch: Partial<Rules>) => commitRules({ ...rules, ...patch });
  const editLlm = (patch: Partial<LlmJudgeRules>) => edit({ llm: { ...llm, ...patch } });

  useEffect(() => {
    refreshDiscoverStatus().catch(() => {});
  }, []);

  return (
    <>
      <Outcome
        shown={shownFollowing.length + shownDiscover.length}
        noun="videos"
        hidden={[...hidden, ...pending].map((h) => ({ ...h, key: h.video.id }))}
        reasons={REASONS}
        row={({ video, reason }, close) => (
          <button className="compact" onClick={() => (close(), play(video))}>
            <div className="media"><Frame id={video.id} size="medium" /></div>
            <Why title={video.title} by={`${video.channel} · ${ago(video.published)}`} reason={reason} />
          </button>
        )}
      />

      <div className="section-head"><h2>Videos</h2></div>
      <div className="group">
        <Pick label="Shortest video" value={rules.minMinutes} options={minutes("Any", 2, 3, 5, 10, 20, 30, 60)} unit="min" onPick={(minMinutes) => edit({ minMinutes })} />
        <Pick label="Longest video" value={rules.maxMinutes} options={minutes("Any", 60, 120, 180, 240)} unit="min" onPick={(maxMinutes) => edit({ maxMinutes })} />
        <Pick label="Published within" value={rules.maxAgeDays} options={[[7, "A week"], [14, "2 weeks"], [30, "A month"], [90, "3 months"], [0, "Any time"]]} unit="days" onPick={(maxAgeDays) => edit({ maxAgeDays })} />
        <Pick label="Videos per channel" value={rules.maxPerChannel} options={[[1, "1"], [2, "2"], [3, "3"], [5, "5"], [0, "No limit"]]} onPick={(maxPerChannel) => edit({ maxPerChannel })} />
        <Switch label="Hide videos I’ve finished" checked={rules.hideFinished} onChange={(hideFinished) => edit({ hideFinished })} />
        <Pick label="Nudge me to stop after" value={rules.dailyBudgetMinutes} options={minutes("Never", 30, 60, 90, 120)} unit="min" onPick={(dailyBudgetMinutes) => edit({ dailyBudgetMinutes })} />
      </div>

      <div className="section-head"><h2>Discover</h2></div>
      <div className="group">
        <Switch
          label="Recommend new channels"
          hint="A few picks a day, of any age, and at most 1 in 5 videos"
          checked={rules.discoverEnabled}
          onChange={(discoverEnabled) => {
            edit({ discoverEnabled });
            if (discoverEnabled) refreshDiscover(true).catch(() => {});
          }}
        />
        {rules.discoverEnabled && (
          <Pick label="Picks per day" value={rules.discoverLimit} options={[3, 6, 10, 15].map((n) => [n, String(n)])} onPick={(discoverLimit) => edit({ discoverLimit })} />
        )}
      </div>

      <div className="section-head"><h2>AI judge</h2></div>
      <div className="group">
        <Switch label="Score videos before showing them" checked={llm.enabled} onChange={(enabled) => editLlm({ enabled })} />
        {llm.enabled && (
          <>
            <Pick label="Lowest score to show" value={llm.minScore} options={[4, 5, 6, 7, 8].map((n) => [n, `${n}/10`])} unit="/10" onPick={(minScore) => editLlm({ minScore })} />
            <Pick label="Videos to score" value={llm.scope === "all" ? 1 : 0} options={[[0, "Discover only"], [1, "Every video"]]} onPick={(n) => editLlm({ scope: n ? "all" : "discover" })} />
            <Switch label="Always hide clickbait" checked={llm.hideBrainrot} onChange={(hideBrainrot) => editLlm({ hideBrainrot })} />
            <Prompt value={llm.prompt} onChange={(prompt) => editLlm({ prompt })} />
          </>
        )}
      </div>
      {llm.enabled && (status.judgeAvailable === false || status.judgeError) && (
        <p className="group-note danger">{status.judgeError ?? "This server has no GEMINI_API_KEY, so nothing can be scored yet."}</p>
      )}

      <WordRules hide={rules.hideWords} allow={rules.allowWords} noun="titles" onChange={edit} />
      <History history={history} onRestore={(r, note) => commitRules(r, note)} defaults={DEFAULT_RULES} source="filter.ts" />
    </>
  );
}

/** What the AI judge is told. Saved when you leave the box, since each new wording means scoring everything again. */
function Prompt({ value, onChange }: { value: string; onChange: (prompt: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="rule-block">
      <div className="head">
        <b>What’s worth watching</b>
        {!isDefaultPrompt(value) && <button className="link" onClick={() => onChange(DEFAULT_LLM_PROMPT)}>Reset</button>}
      </div>
      <textarea
        className="prompt-edit"
        value={text}
        aria-label="What’s worth watching"
        onChange={(e) => setText(e.target.value)}
        onBlur={() => (text.trim() ? onChange(text) : setText(value))}
      />
    </div>
  );
}

// ---------- news ----------

const NEWS_REASONS: Record<NewsRuleKey, string> = {
  maxAgeHours: "Too old",
  minChars: "Too short",
  hideReposts: "Reposts",
  hideReplies: "Replies",
  hideWords: "Words",
  allowWords: "Words",
  hideRead: "Read",
};

function NewsAlgorithm() {
  const { rules, shown, hidden } = useNews();
  const history = useStore((s) => s.newsHistory);
  const edit = (patch: Partial<NewsRules>) => commitNewsRules({ ...rules, ...patch });
  return (
    <>
      <Outcome
        shown={shown.length}
        noun="posts"
        hidden={hidden.map((h) => ({ ...h, key: h.item.id }))}
        reasons={NEWS_REASONS}
        row={({ item, reason }) => (
          <button className="compact" onClick={() => openExternalUrl(item.url)}>
            <NewsAvatar id={item.sourceId} title={item.sourceTitle} size={34} />
            <Why title={item.title} by={`${item.sourceTitle} · ${ago(item.published)}`} reason={reason} />
          </button>
        )}
      />

      <div className="section-head"><h2>Posts</h2></div>
      <div className="group">
        <Pick label="Published within" value={rules.maxAgeHours} options={[[12, "12 hours"], [24, "24 hours"], [48, "2 days"], [168, "A week"], [0, "Any time"]]} unit="hours" onPick={(maxAgeHours) => edit({ maxAgeHours })} />
        <Pick label="Shortest post" value={rules.minChars} options={[[0, "Any"], ...[25, 40, 80, 140].map((n): Option => [n, `${n} characters`])]} unit="characters" onPick={(minChars) => edit({ minChars })} />
        <Switch label="Hide reposts" checked={rules.hideReposts} onChange={(hideReposts) => edit({ hideReposts })} />
        <Switch label="Hide replies" checked={rules.hideReplies} onChange={(hideReplies) => edit({ hideReplies })} />
        <Switch label="Hide stories I’ve read" checked={rules.hideRead} onChange={(hideRead) => edit({ hideRead })} />
      </div>

      <WordRules hide={rules.hideWords} allow={rules.allowWords} noun="posts" onChange={edit} />
      <History history={history} onRestore={(r, note) => commitNewsRules(r, note)} defaults={DEFAULT_NEWS_RULES} source="newsFilter.ts" />
    </>
  );
}

// ---------- shared by both ----------

/** The result of all the rules, always in view while you change them. Tap to see everything hidden, and why. */
function Outcome<K extends string, H extends { key: string; rule: K }>({
  shown,
  noun,
  hidden,
  reasons,
  row,
}: {
  shown: number;
  noun: string;
  hidden: H[];
  reasons: Record<K, string>;
  row: (h: H, close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [only, setOnly] = useState<string | null>(null);
  const counts = new Map<string, number>();
  for (const h of hidden) counts.set(reasons[h.rule], (counts.get(reasons[h.rule]) ?? 0) + 1);
  const close = () => (setOpen(false), setOnly(null));
  return (
    <>
      <div className="outcome-bar">
        <button className="outcome" onClick={() => setOpen(true)} disabled={!hidden.length}>
          <span><b>{shown}</b> {noun} shown</span>
          <span>{hidden.length} hidden{hidden.length > 0 && <Icon name="right" size={16} />}</span>
        </button>
      </div>
      {open && (
        <Sheet onClose={close} label={`Hidden ${noun}`} full>
          <div className="sheet-title"><h2>Hidden by your rules</h2></div>
          <div className="chips">
            <button className={`chip${only ? "" : " on"}`} onClick={() => setOnly(null)}>All {hidden.length}</button>
            {[...counts].map(([reason, count]) => (
              <button key={reason} className={`chip${only === reason ? " on" : ""}`} onClick={() => setOnly(reason)}>{reason} {count}</button>
            ))}
          </div>
          {hidden.filter((h) => !only || reasons[h.rule] === only).map((h) => <div key={h.key} className="hidden-row">{row(h, close)}</div>)}
        </Sheet>
      )}
    </>
  );
}

function Why({ title, by, reason }: { title: string; by: string; reason: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="t">{title}</div>
      <div className="s">{by}</div>
      <span className="why"><Icon name="eyeOff" size={13} /> {reason}</span>
    </div>
  );
}

type Option = [number, string];

function Pick({ label, value, options, unit = "", onPick }: { label: string; value: number; options: Option[]; unit?: string; onPick: (n: number) => void }) {
  const known = options.some(([n]) => n === value);
  return (
    <label className="row static">
      <span className="label">{label}</span>
      <span className="pick">
        <select value={value} onChange={(e) => onPick(Number(e.target.value))}>
          {!known && <option value={value}>{value} {unit}</option>}
          {options.map(([n, text]) => <option key={n} value={n}>{text}</option>)}
        </select>
        <Icon name="down" size={16} />
      </span>
    </label>
  );
}

function Switch({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="row static">
      <span className="label">{label}{hint && <small>{hint}</small>}</span>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </label>
  );
}

function WordRules({ hide, allow, noun, onChange }: { hide: string[]; allow: string[]; noun: string; onChange: (patch: { hideWords?: string[]; allowWords?: string[] }) => void }) {
  return (
    <>
      <div className="section-head"><h2>Words</h2></div>
      <div className="group">
        <Words title={`Hide ${noun} with`} words={hide} onChange={(hideWords) => onChange({ hideWords })} />
        <Words title="Unless they also have" words={allow} onChange={(allowWords) => onChange({ allowWords })} />
      </div>
      <p className="group-note">Matches whole words. End with * to match the start of a word: react* hides “reaction”.</p>
    </>
  );
}

function Words({ title, words, onChange }: { title: string; words: string[]; onChange: (w: string[]) => void }) {
  const [text, setText] = useState("");
  const add = () => {
    const fresh = text.split(",").map((w) => w.trim()).filter((w) => w && !words.includes(w));
    if (fresh.length) onChange([...words, ...fresh]);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" && e.key !== ",") return;
    e.preventDefault();
    add();
  };
  return (
    <div className="rule-block">
      <div className="head"><b>{title}</b></div>
      <div className="words">
        {words.map((w) => (
          <button key={w} className="word press" onClick={() => onChange(words.filter((x) => x !== w))} aria-label={`Remove ${w}`}>
            {w} <Icon name="close" size={14} />
          </button>
        ))}
        <input className="word add" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} onBlur={add} placeholder="Add word" aria-label={title} enterKeyHint="done" autoCapitalize="off" />
      </div>
    </div>
  );
}

function History<R>({
  history,
  onRestore,
  defaults,
  source,
}: {
  history: { v: number; at: number; rules: R; changes: string[]; note?: string }[];
  onRestore: (rules: R, note: string) => void;
  defaults: R;
  source: string;
}) {
  const current = history[history.length - 1];
  const restore = (rules: R, note: string) => {
    onRestore(rules, note);
    toast(note, { label: "Undo", run: () => onRestore(current.rules, `Restored v${current.v}`) });
  };
  return (
    <details className="history">
      <summary>History <span>v{current.v}</span><Icon name="down" size={18} /></summary>
      <ol>
        {[...history].reverse().map((h) => (
          <li key={h.v}>
            <div>
              <b>v{h.v}</b> <span>{h.note ? `${h.note} · ` : ""}{new Date(h.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
              <p>{h.changes.join(", ")}</p>
            </div>
            {h === current ? <span className="value">Current</span> : <button className="link" onClick={() => restore(h.rules, `Restored v${h.v}`)}>Restore</button>}
          </li>
        ))}
      </ol>
      <div className="history-foot">
        <button className="btn" onClick={() => restore(defaults, "Reset to defaults")}>Reset to defaults</button>
        <button className="link" onClick={() => openExternalUrl(`${REPO_URL}/blob/main/src/lib/${source}`)}>Read the code</button>
      </div>
    </details>
  );
}
