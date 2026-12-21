import { useMemo } from "react";
import { buildDailyBrief } from "./brief";
import { applyNewsRules } from "./newsFilter";
import { currentNewsRules, useStore } from "./store";

/**
 * Everything News and Algorithm need from the store, computed once per change.
 * News passes the read list from when you arrived, so a story you open dims in place instead of vanishing under your thumb.
 */
export function useNews(readBefore?: Record<string, number>) {
  const sources = useStore((s) => s.newsSources);
  const feeds = useStore((s) => s.newsFeeds);
  const readNow = useStore((s) => s.newsRead);
  const read = readBefore ?? readNow;
  const rules = useStore(currentNewsRules);

  const all = useMemo(() => {
    const allowed = new Set(sources.map((s) => s.id));
    return Object.values(feeds)
      .filter((f) => allowed.has(f.id))
      .flatMap((f) => f.items);
  }, [sources, feeds]);

  const readIds = useMemo(() => new Set(Object.keys(read)), [read]);

  // Anchor `now` to the latest feed refresh (or current clock when newer) so age filtering stays crisp.
  const latestFetchedAt = useMemo(() => {
    let max = 0;
    for (const f of Object.values(feeds)) {
      if (f.fetchedAt > max) max = f.fetchedAt;
    }
    return max;
  }, [feeds]);

  const { shown, hidden } = useMemo(
    () => applyNewsRules(all, rules, { now: Math.max(Date.now(), latestFetchedAt), read: readIds }),
    [all, rules, readIds, latestFetchedAt],
  );

  const stories = useMemo(() => buildDailyBrief(shown), [shown]);

  return { shown, hidden, stories, readNow, rules };
}
