import { useSyncExternalStore } from "react";

// Three tabs, the pages under Library, and a page per channel, kept in the URL hash so Back and reloads behave.

export type Tab = "feed" | "news" | "library";
export type Route = Tab | "algorithm" | "library/channels" | "library/sources" | "library/ratings" | `channel/${string}`;
const ROUTES: Route[] = ["feed", "news", "library", "algorithm", "library/channels", "library/sources", "library/ratings"];
const CHANNEL_ROUTE = /^channel\/UC[\w-]{22}$/;

function read(): Route {
  const hash = location.hash.slice(1) as Route;
  return ROUTES.includes(hash) || CHANNEL_ROUTE.test(hash) ? hash : "feed";
}

let route: Route = typeof location === "undefined" ? "feed" : read();
const listeners = new Set<() => void>();
const scrollBy = new Map<Route, number>();
let moved = false; // whether Back would stay inside the app

/** Something the next screen should do on arrival, such as searching for a channel, or the name of a channel still loading. */
export let intent: { channelQuery?: string; channelTitle?: string; algorithmTab?: "videos" | "news" } = {};

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    scrollBy.set(route, window.scrollY);
    route = read();
    moved = true;
    listeners.forEach((l) => l());
    requestAnimationFrame(() => window.scrollTo(0, scrollBy.get(route) ?? 0));
  });
}

export function useRoute(): Route {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => route);
}

export function navigate(next: Route, nextIntent: typeof intent = {}): void {
  intent = nextIntent;
  if (next === route) {
    window.scrollTo({ top: 0, behavior: "smooth" }); // tapping the current tab scrolls to the top
    return;
  }
  if (next !== tabOf(next)) scrollBy.delete(next); // sub-pages open at the top
  location.hash = next === "feed" ? "" : next;
}

/** Every episode from one channel. */
export function openChannel(id: string, title: string): void {
  navigate(`channel/${id}`, { channelTitle: title });
}

export function goBack(): void {
  if (moved) history.back();
  else navigate(tabOf(route));
}

export function tabOf(r: Route): Tab {
  if (r === "feed" || r.startsWith("channel/")) return "feed";
  return r === "news" ? "news" : "library";
}
