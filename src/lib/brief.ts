import type { NewsItem } from "./types";

/**
 * Deterministic daily brief engine ($0, no LLM required).
 *
 * Groups items that cover the same real-world story (shared canonical URL or strong lexical overlap
 * across distinct sources) into "Key Events", extracts concise non-duplicate takeaways, classifies
 * stories into clean editorial topics, and balances single-source stories so high-volume wire feeds
 * never drown out lower-frequency publications.
 */

export type NewsTopic = "tech" | "world" | "business" | "science";

export const NEWS_TOPIC_META: { id: "all" | NewsTopic; label: string }[] = [
  { id: "all", label: "Top" },
  { id: "tech", label: "Tech & AI" },
  { id: "world", label: "World" },
  { id: "business", label: "Business" },
  { id: "science", label: "Science" },
];

export type EventCluster = {
  id: string;
  headline: string;
  summary: string;
  takeaways: string[];
  latestAt: string;
  image?: string;
  imageRef?: { sourceId: string; itemId: string };
  topic: NewsTopic;
  sources: { id: string; title: string }[];
  items: NewsItem[];
};

export type NewsStory = {
  id: string;
  headline: string;
  summary: string;
  takeaways: string[];
  published: string;
  topic: NewsTopic;
  image?: string;
  imageRef?: { sourceId: string; itemId: string };
  sources: { id: string; title: string }[];
  lead: NewsItem;
  items: NewsItem[];
  isEvent: boolean;
};

export type DailyBrief = {
  events: EventCluster[];
  insights: NewsItem[];
  /** Unified, source-balanced Perplexity-style story stream (multi-source events first, then interleaved stories). */
  stories: NewsStory[];
};

const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "have", "will", "are", "was", "were", "has",
  "had", "but", "not", "you", "your", "all", "can", "about", "into", "over", "after", "more", "out",
  "new", "says", "said", "say", "how", "why", "what", "when", "where", "who", "its", "their", "they",
  "them", "his", "her", "our", "been", "being", "than", "then", "also", "just", "only", "very",
  "most", "some", "many", "much", "such", "may", "might", "could", "would", "should", "now", "today",
  "here", "there", "report", "reports", "news", "update", "latest", "read", "watch", "post", "thread",
  "via", "from", "https", "http", "www", "com", "org", "net",
]);

type Prepared = {
  item: NewsItem;
  publishedMs: number;
  canonicalUrl: string | null;
  tokens: Set<string>;
  entities: Set<string>;
};

export function buildDailyBrief(items: NewsItem[]): DailyBrief {
  const ordered = [...items].sort((a, b) => Date.parse(b.published) - Date.parse(a.published) || a.id.localeCompare(b.id));
  const prepared: Prepared[] = ordered.map((item) => ({
    item,
    publishedMs: Date.parse(item.published),
    canonicalUrl: canonicalizeUrl(item.url),
    tokens: tokenize(`${item.title} ${item.text.slice(0, 260)}`),
    entities: extractEntities(`${item.title} ${item.text.slice(0, 220)}`),
  }));

  // Single-linkage clustering accelerated by an inverted token/URL index so unrelated items are never compared.
  const clusters: Prepared[][] = [];
  const clustersByToken = new Map<string, number[]>();
  const clustersByUrl = new Map<string, number[]>();

  const indexEntry = (clusterIdx: number, entry: Prepared) => {
    if (entry.canonicalUrl) {
      let list = clustersByUrl.get(entry.canonicalUrl);
      if (!list) clustersByUrl.set(entry.canonicalUrl, (list = []));
      if (list[list.length - 1] !== clusterIdx) list.push(clusterIdx);
    }
    for (const token of entry.tokens) {
      let list = clustersByToken.get(token);
      if (!list) clustersByToken.set(token, (list = []));
      if (list[list.length - 1] !== clusterIdx) list.push(clusterIdx);
    }
  };

  for (const entry of prepared) {
    // Collect candidate clusters sharing the canonical URL or >= 2 tokens (matches similarity() pre-condition).
    const hitCounts = new Map<number, number>();
    const candidates = new Set<number>();
    if (entry.canonicalUrl) {
      for (const idx of clustersByUrl.get(entry.canonicalUrl) ?? []) candidates.add(idx);
    }
    for (const token of entry.tokens) {
      const list = clustersByToken.get(token);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        const idx = list[i];
        const next = (hitCounts.get(idx) ?? 0) + 1;
        hitCounts.set(idx, next);
        if (next === 2) candidates.add(idx);
      }
    }

    let bestClusterIdx = -1;
    let bestScore = 0;

    for (const idx of candidates) {
      const cluster = clusters[idx];
      // Only group stories within 36 hours of the cluster's newest post.
      if (Math.abs(cluster[0].publishedMs - entry.publishedMs) > 36 * 3_600_000) continue;

      let clusterMax = 0;
      for (const member of cluster) {
        const s = similarity(entry, member);
        if (s > clusterMax) clusterMax = s;
      }
      if (clusterMax > bestScore) {
        bestScore = clusterMax;
        bestClusterIdx = idx;
      }
    }

    if (bestClusterIdx !== -1 && bestScore >= 0.42) {
      clusters[bestClusterIdx].push(entry);
      indexEntry(bestClusterIdx, entry);
    } else {
      const newIdx = clusters.length;
      clusters.push([entry]);
      indexEntry(newIdx, entry);
    }
  }

  const events: EventCluster[] = [];
  const singles: NewsItem[] = [];

  for (const group of clusters) {
    const distinctSources = uniqueSources(group.map((g) => g.item));
    // A "Key Event" has multiple distinct sources covering the same story (or 2+ posts on the exact same link).
    const sameLinkGroup = group.length >= 2 && group[0].canonicalUrl !== null && group.every((g) => g.canonicalUrl === group[0].canonicalUrl);
    if (distinctSources.length >= 2 || sameLinkGroup) {
      const clusterItems = group.map((g) => g.item);
      const lead = pickLead(clusterItems);
      const summary = bestSummary(clusterItems, lead);
      const takeaways = buildTakeaways(clusterItems, lead);
      const imgHolder = lead.image ? lead : clusterItems.find((it) => Boolean(it.image));
      events.push({
        id: `event:${lead.id}`,
        headline: lead.title,
        summary,
        takeaways,
        latestAt: clusterItems[0].published,
        ...(imgHolder?.image ? { image: imgHolder.image, imageRef: { sourceId: imgHolder.sourceId, itemId: imgHolder.id } } : {}),
        topic: classifyNewsTopic(clusterItems),
        sources: distinctSources,
        items: clusterItems,
      });
    } else {
      // Collapse near-duplicate posts from the *same* source (keep the newest).
      singles.push(group[0].item);
    }
  }

  // Sort events by breadth (more distinct sources first), then recency.
  events.sort((a, b) => b.sources.length - a.sources.length || Date.parse(b.latestAt) - Date.parse(a.latestAt));

  // Insights: chronological single-source items.
  const insights = [...singles].sort((a, b) => Date.parse(b.published) - Date.parse(a.published));

  // Unified Perplexity Discover stories: multi-source events first, followed by round-robin source-balanced stories.
  const eventStories: NewsStory[] = events.map((ev) => ({
    id: ev.id,
    headline: ev.headline,
    summary: ev.summary,
    takeaways: ev.takeaways,
    published: ev.latestAt,
    topic: ev.topic,
    ...(ev.image ? { image: ev.image, imageRef: ev.imageRef } : {}),
    sources: ev.sources,
    lead: pickLead(ev.items),
    items: ev.items,
    isEvent: true,
  }));

  const balancedSingles = balanceBySource(insights);
  const singleStories: NewsStory[] = balancedSingles.map((item) => ({
    id: item.id,
    headline: item.title,
    summary: cleanSummary(item),
    takeaways: [],
    published: item.published,
    topic: classifyNewsTopic([item]),
    ...(item.image ? { image: item.image, imageRef: { sourceId: item.sourceId, itemId: item.id } } : {}),
    sources: [{ id: item.sourceId, title: item.sourceTitle }],
    lead: item,
    items: [item],
    isEvent: false,
  }));

  // Ensure the very first story (Hero) is visual when possible without displacing a major multi-source story.
  const stories = [...eventStories, ...singleStories];
  if (stories.length > 1 && !stories[0].image) {
    const heroIdx = stories.slice(0, 6).findIndex((s) => Boolean(s.image) && (s.isEvent || !stories[0].isEvent));
    if (heroIdx > 0) {
      const [hero] = stories.splice(heroIdx, 1);
      stories.unshift(hero);
    }
  }

  return { events, insights, stories };
}

/**
 * Round-robin interleave across sources so high-frequency wire accounts (e.g. 30 posts/day)
 * never flood the top of the Discover feed ahead of quieter publications.
 */
export function balanceBySource(items: NewsItem[]): NewsItem[] {
  if (items.length <= 1) return items;
  const buckets = new Map<string, NewsItem[]>();
  for (const item of items) {
    let list = buckets.get(item.sourceId);
    if (!list) buckets.set(item.sourceId, (list = []));
    list.push(item);
  }
  // Within each source bucket, keep newest first, giving a gentle nudge to items with editorial summaries/images on ties.
  const orderedBuckets = [...buckets.values()].sort(
    (a, b) => Date.parse(b[0].published) - Date.parse(a[0].published),
  );
  const out: NewsItem[] = [];
  let round = 0;
  while (out.length < items.length) {
    let added = false;
    for (const bucket of orderedBuckets) {
      if (round < bucket.length) {
        out.push(bucket[round]);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return out;
}

const TECH_SOURCE_RE = /(?:^hn:|simonwillison|emollick|natolambert|openai\.com|deepmind\.google|huggingface\.co|theverge|arstechnica|techcrunch|404media|caseynewton|stratechery|pragmaticengineer|daringfireball|wired\.com|github\.com)/i;
const BUSINESS_SOURCE_RE = /(?:bloomberg|financialtimes|ft\.com|wsj\.com|economist\.com|pkrugman|cnbc|barrons)/i;
const SCIENCE_SOURCE_RE = /(?:quantamagazine|nature\.com|science\.org|newscientist|scientificamerican|nasa\.gov|arxiv\.org)/i;

const TECH_KW_RE = /\b(?:ai|artificial intelligence|openai|anthropic|claude|gemini|chatgpt|llm|gpu|nvidia|apple|google|microsoft|meta|tesla|semiconductor|chip|chips|software|cybersecurity|hacker|startup|robotics|robot|quantum computing|open[- ]source|algorithm|model|models|data center|silicon valley)\b/i;
const BUSINESS_KW_RE = /\b(?:fed|federal reserve|inflation|interest rate|interest rates|stock|stocks|shares|market|markets|wall street|treasury|gdp|tariff|tariffs|ipo|merger|acquisition|earnings|revenue|billion|trillion|economy|economic|recession|central bank|oil price|crypto|bitcoin|penthouse|housing|trade boom)\b/i;
const SCIENCE_KW_RE = /\b(?:nasa|space|asteroid|planet|galaxy|physics|quantum|biology|genome|protein|vaccine|clinical trial|cancer|climate|carbon|fusion|solar|neuroscience|archaeolog|fossil|species|researchers|scientists|study finds|telescope|earthquake)\b/i;

/** Deterministic, zero-cost topic classifier for Perplexity-style topic tabs. */
export function classifyNewsTopic(items: NewsItem[]): NewsTopic {
  const lead = items[0];
  if (!lead) return "world";
  const text = items.slice(0, 3).map((i) => `${i.title} ${i.text.slice(0, 140)}`).join(" ");

  if (TECH_KW_RE.test(text)) return "tech";
  if (SCIENCE_KW_RE.test(text)) return "science";
  if (BUSINESS_KW_RE.test(text)) return "business";

  const srcHints = items.map((i) => `${i.sourceId} ${i.domain ?? ""}`).join(" ");
  if (TECH_SOURCE_RE.test(srcHints)) return "tech";
  if (SCIENCE_SOURCE_RE.test(srcHints)) return "science";
  if (BUSINESS_SOURCE_RE.test(srcHints)) return "business";
  return "world";
}

function similarity(a: Prepared, b: Prepared): number {
  if (a.canonicalUrl && b.canonicalUrl && a.canonicalUrl === b.canonicalUrl) return 1;
  if (!a.tokens.size || !b.tokens.size) return 0;

  let shared = 0;
  for (const t of a.tokens) if (b.tokens.has(t)) shared++;
  if (shared < 2) return 0;

  let sharedEntities = 0;
  for (const e of a.entities) if (b.entities.has(e)) sharedEntities++;

  // Overlap coefficient (min-denominator) handles short headline + longer post well,
  // damped by Dice so tiny 2-word overlaps don't over-trigger.
  const dice = (2 * shared) / (a.tokens.size + b.tokens.size);
  const overlap = shared / Math.min(a.tokens.size, b.tokens.size);
  const entityBoost = sharedEntities >= 2 ? 0.2 : sharedEntities === 1 && shared >= 3 ? 0.1 : 0;

  // Require at least 3 shared words OR 2 shared named entities to prevent generic overlap.
  if (shared < 3 && sharedEntities < 2) return 0;
  return Math.min(1, dice * 0.55 + overlap * 0.45 + entityBoost);
}

function tokenize(text: string): Set<string> {
  const words = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/https?:\/\/\S+/gi, " ")
    .toLowerCase()
    .match(/[a-z0-9]{3,}/g);
  const set = new Set<string>();
  if (!words) return set;
  for (const w of words) {
    if (STOPWORDS.has(w)) continue;
    // Simple stem for common plurals so "tariffs" and "tariff" match.
    const stem = w.length > 5 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
    set.add(stem);
  }
  return set;
}

function extractEntities(text: string): Set<string> {
  const cleaned = text.replace(/https?:\/\/\S+/gi, " ");
  const matches = cleaned.match(/\b(?:[A-Z][a-zA-Z0-9]{2,}|[A-Z]{2,}|[0-9]+(?:\.[0-9]+)?[%BMK]?)\b/g);
  const set = new Set<string>();
  if (!matches) return set;
  for (const m of matches) {
    const lower = m.toLowerCase();
    if (!STOPWORDS.has(lower) && lower.length >= 2) set.add(lower);
  }
  return set;
}

export function canonicalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    // Don't treat a bare social profile or post permalink as a shared external article URL.
    if (host === "bsky.app" || host === "news.ycombinator.com") return null;
    // Strip tracking query params.
    const kept = [...u.searchParams.entries()].filter(([k]) => !/^(utm_|ref|source|fbclid|gclid|mc_|s$|si$|smid|at_medium|at_campaign)/i.test(k));
    const query = kept.length ? `?${new URLSearchParams(kept).toString()}` : "";
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${path}${query}`;
  } catch {
    return null;
  }
}

function uniqueSources(items: NewsItem[]): { id: string; title: string }[] {
  const seen = new Map<string, string>();
  for (const item of items) {
    if (!seen.has(item.sourceId)) seen.set(item.sourceId, item.sourceTitle);
  }
  return [...seen].map(([id, title]) => ({ id, title }));
}

function pickLead(items: NewsItem[]): NewsItem {
  // Prefer a clean headline (35..125 chars) with an editorial summary and image over a bare stub.
  return [...items].sort((a, b) => leadScore(b) - leadScore(a))[0];
}

function leadScore(item: NewsItem): number {
  let score = 0;
  if (item.sourceKind === "rss") score += 2;
  if (item.image) score += 2;
  if (item.title.length >= 35 && item.title.length <= 125 && !item.title.endsWith("…")) score += 2;
  if (cleanSummary(item).length >= 40) score += 2;
  return score;
}

function bestSummary(items: NewsItem[], lead: NewsItem): string {
  const primary = cleanSummary(lead);
  if (primary) return primary;
  for (const item of items) {
    if (item.id === lead.id) continue;
    const alt = cleanSummary(item);
    if (alt) return alt;
  }
  return "";
}

function cleanSummary(item: NewsItem): string {
  const body = item.text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\bwww\.[a-z0-9.-]+\/\S*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!body || body.toLowerCase() === item.title.toLowerCase()) return "";
  // Drop the title prefix if the body repeats the headline verbatim.
  const withoutTitle = body.toLowerCase().startsWith(item.title.toLowerCase())
    ? body.slice(item.title.length).replace(/^[\s:—–-]+/, "")
    : body;
  if (!withoutTitle || withoutTitle.length < 24) return "";
  // Skip bare shortlink remnants (e.g. "reut.rs/4jS9A7j").
  if (/^[a-z0-9.-]+\/[a-z0-9._-]+$/i.test(withoutTitle)) return "";
  const sentences = splitSentences(withoutTitle);
  const picked = sentences.length ? sentences.slice(0, 2).join(" ") : withoutTitle;
  return picked.length > 240 ? `${picked.slice(0, 238).trimEnd()}…` : picked;
}

function buildTakeaways(items: NewsItem[], lead: NewsItem): string[] {
  const leadTokens = tokenize(`${lead.title} ${lead.text.slice(0, 200)}`);
  const out: string[] = [];
  const usedSources = new Set<string>([lead.sourceId]);

  for (const item of items) {
    if (usedSources.has(item.sourceId)) continue;
    const candidate = cleanSummary(item) || (item.title.length >= 28 ? item.title : splitSentences(item.text)[0] ?? "");
    if (!candidate) continue;
    const tokens = tokenize(candidate);
    let overlap = 0;
    for (const t of tokens) if (leadTokens.has(t)) overlap++;
    // Only include as an extra bullet if it adds a genuinely new detail or angle.
    if (tokens.size > 0 && overlap / tokens.size < 0.72) {
      out.push(`${item.sourceTitle}: ${candidate.length > 150 ? `${candidate.slice(0, 148).trimEnd()}…` : candidate}`);
      usedSources.add(item.sourceId);
    }
    if (out.length >= 3) break;
  }
  return out;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20);
}
