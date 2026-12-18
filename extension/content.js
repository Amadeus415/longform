(() => {
  const hidden = "data-longform-hidden";
  const cards = [
    "ytd-rich-item-renderer",
    "ytd-video-renderer",
    "ytd-grid-video-renderer",
    "ytd-compact-video-renderer",
    "yt-lockup-view-model",
  ].join(", ");
  const titles = "a#video-title, a#video-title-link, a.yt-lockup-metadata-view-model__title";
  const shortsLinks = [
    'a[href^="/shorts/"]',
    'a[href^="https://www.youtube.com/shorts/"]',
    'a[href^="https://youtube.com/shorts/"]',
  ].join(", ");
  const shortsLockups = "ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer";
  const shortsMarkers = `${shortsLockups}, [overlay-style="SHORTS"]`;
  const shelves = "ytd-rich-section-renderer, ytd-rich-shelf-renderer, ytd-reel-shelf-renderer, grid-shelf-view-model";
  const guideItems = "ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer";
  const candidates = `${cards}, ${shelves}, ${shortsLockups}, ${guideItems}`;

  const feedRoots = {
    "/": 'ytd-browse[page-subtype="home"], ytd-rich-grid-renderer',
    "/feed/subscriptions": 'ytd-browse[page-subtype="subscriptions"], ytd-rich-grid-renderer',
    "/results": "ytd-search",
    "/watch": "ytd-watch-flexy #related",
  };

  let settings;
  let blockedPhrases = [];
  let allowedPhrases = [];
  let pathname;
  let rescan = true;
  let frame = 0;
  const pending = new Set();

  function isShortsShelf(element) {
    if (element.matches("ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts]")) return true;
    if (!element.matches("ytd-rich-section-renderer, grid-shelf-view-model")) return false;
    if (element.querySelector("ytd-rich-shelf-renderer[is-shorts], ytd-reel-shelf-renderer")) return true;
    const shorts = element.querySelector(shortsLockups);
    return !!shorts && !element.querySelector("yt-lockup-view-model, ytd-video-renderer, ytd-grid-video-renderer");
  }

  function shouldHide(element) {
    if (!settings.enabled) return false;
    if (element.matches(guideItems)) {
      return settings.hideShorts && !!element.querySelector(`${shortsLinks}, a[href="/shorts"]`);
    }

    const feedRoot = feedRoots[pathname];
    if (!feedRoot || !element.closest(feedRoot)) return false;

    if (element.matches(shelves)) return settings.hideShorts && isShortsShelf(element);
    if (element.matches(shortsLockups)) return settings.hideShorts;
    if (element.parentElement?.closest(cards)) return false;

    const titleLink = element.querySelector(titles);
    if (
      settings.hideShorts &&
      (element.querySelector(shortsMarkers) || titleLink?.matches(shortsLinks) ||
        element.querySelector(`#thumbnail:is(${shortsLinks}), a.yt-lockup-view-model__content-image:is(${shortsLinks})`))
    ) return true;

    const title = normalizeTitle(titleLink?.textContent || titleLink?.getAttribute("title") || "");
    return blockedPhrases.some(phrase => phrase.test(title)) &&
      !allowedPhrases.some(phrase => phrase.test(title));
  }

  function schedule() {
    if (!settings || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pathname !== location.pathname) {
        pathname = location.pathname;
        rescan = true;
      }
      const elements = rescan ? document.querySelectorAll(`${candidates}, [${hidden}]`) : pending;
      for (const element of elements) {
        if (element.isConnected) element.toggleAttribute(hidden, shouldHide(element));
      }
      pending.clear();
      rescan = false;
    });
  }

  const observer = new MutationObserver(records => {
    if (pathname !== location.pathname) rescan = true;
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      let candidate = target?.closest(candidates);
      while (candidate) {
        pending.add(candidate);
        candidate = candidate.parentElement?.closest(candidates);
      }
      // A reused browse container can be reassigned to another YouTube page.
      if (record.attributeName === "page-subtype") rescan = true;
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(candidates)) pending.add(node);
        for (const element of node.querySelectorAll(candidates)) pending.add(element);
      }
    }
    if (rescan || pending.size) schedule();
  });

  function updateSettings(stored) {
    settings = readLongformSettings(stored);
    blockedPhrases = compilePhrases(settings.blockedPhrases);
    allowedPhrases = compilePhrases(settings.allowedPhrases);
    rescan = true;
    schedule();
  }

  async function start() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && longformStorageKey in changes) {
        updateSettings(changes[longformStorageKey].newValue);
      }
    });
    try {
      const stored = await chrome.storage.local.get(longformStorageKey);
      if (!settings) updateSettings(stored[longformStorageKey]);
    } catch (error) {
      console.warn("Longform could not read settings.", error);
      if (!settings) updateSettings();
    }
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["href", "title", "is-shorts", "overlay-style", "page-subtype"],
    });
    document.addEventListener("yt-navigate-finish", schedule);
    window.addEventListener("popstate", schedule);
  }

  void start();
})();
