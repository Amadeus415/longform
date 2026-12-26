import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  apiFetch,
  clearAuthTokens,
  consumeNativePkceVerifier,
  getServerUrl,
  initApi,
  needsServerConfig,
  onUnauthorized,
  refreshMediaTokenIfStale,
  setAuthTokens,
} from "./lib/api";
import { refreshDiscover, refreshDiscoverStatus } from "./lib/discover";
import { refreshFeeds } from "./lib/feed";
import { navigate, tabOf, useRoute, type Tab } from "./lib/nav";
import {
  closeAuthBrowser,
  hideSplashScreen,
  isNative,
  onAppStateChange,
  onDeepLink,
  syncStatusBar,
} from "./lib/native";
import { refreshNews } from "./lib/newsFeed";
import { restore } from "./lib/player";
import { claimLibrary, getState, useStore } from "./lib/store";
import { flushPendingSync, pullAndSync, startCloudSync, stopCloudSync, useSyncStatus } from "./lib/sync";
import { loadSubscriptions, receiveYoutubeReturn, useYoutubeImport } from "./lib/youtubeImport";
import { Feed } from "./views/Feed";
import { Lock } from "./views/Lock";
import { MiniPlayer, PlayerSheet } from "./views/Player";
import { RatingHost } from "./views/Rating";
import { ActionHost, Icon, Toasts, type IconName } from "./views/ui";

const loadNews = () => import("./views/News");
const loadAlgorithm = () => import("./views/Algorithm");
const loadLibrary = () => import("./views/Library");
const loadChannel = () => import("./views/Channel");

const News = lazy(() => loadNews().then((m) => ({ default: m.News })));
const Algorithm = lazy(() => loadAlgorithm().then((m) => ({ default: m.Algorithm })));
const Library = lazy(() => loadLibrary().then((m) => ({ default: m.Library })));
const Channels = lazy(() => import("./views/Channels").then((m) => ({ default: m.Channels })));
const Channel = lazy(() => loadChannel().then((m) => ({ default: m.Channel })));
const Ratings = lazy(() => import("./views/Ratings").then((m) => ({ default: m.Ratings })));
const YoutubeImport = lazy(() => import("./views/YoutubeImport").then((m) => ({ default: m.YoutubeImport })));
const NewsSources = lazy(() => import("./views/NewsSources").then((m) => ({ default: m.NewsSources })));
const Onboarding = lazy(() => import("./views/Onboarding").then((m) => ({ default: m.Onboarding })));

const TABS: { id: Tab; label: string; icon: IconName; active: IconName }[] = [
  { id: "feed", label: "Videos", icon: "home", active: "homeFill" },
  { id: "news", label: "News", icon: "news", active: "newsFill" },
  { id: "library", label: "Library", icon: "you", active: "you" },
];

type AuthState = {
  checking: boolean;
  needsServer: boolean;
  serverUrl: string;
  protected: boolean;
  authenticated: boolean;
  syncEnabled: boolean;
  connectionError?: boolean;
  email?: string;
  name?: string;
  authError?: string | null;
  publicSignup?: boolean;
  youtubeConnect?: boolean;
  methods: { google: boolean; password: boolean };
};

export function App() {
  const route = useRoute();
  const theme = useStore((s) => s.settings.theme);
  const channelCount = useStore((s) => s.channels.length);
  const newsSourceCount = useStore((s) => s.newsSources.length);
  const sync = useSyncStatus();
  const importing = useYoutubeImport().step;
  const [auth, setAuth] = useState<AuthState>({
    checking: true,
    needsServer: false,
    serverUrl: "",
    protected: false,
    authenticated: true,
    syncEnabled: false,
    methods: { google: false, password: false },
  });

  const refreshAuth = useCallback(async () => {
    await initApi();
    const currentServer = getServerUrl();
    if (needsServerConfig()) {
      setAuth({
        checking: false,
        needsServer: true,
        serverUrl: "",
        protected: true,
        authenticated: false,
        syncEnabled: false,
        methods: { google: false, password: false },
      });
      hideSplashScreen();
      return;
    }

    try {
      const res = await apiFetch("/api/auth/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const data = await res.json();
      if (typeof data.mediaToken === "string") {
        await setAuthTokens({ mediaToken: data.mediaToken });
      }
      if (typeof data.user?.id === "string" && claimLibrary(data.user.id)) return location.reload();
      setAuth({
        checking: false,
        needsServer: false,
        serverUrl: currentServer,
        protected: Boolean(data.protected),
        authenticated: Boolean(data.authenticated),
        syncEnabled: Boolean(data.syncEnabled),
        connectionError: false,
        email: typeof data.user?.email === "string" ? data.user.email : typeof data.email === "string" ? data.email : undefined,
        name: typeof data.user?.name === "string" ? data.user.name : undefined,
        authError: null,
        publicSignup: Boolean(data.publicSignup),
        youtubeConnect: Boolean(data.youtubeConnect),
        methods: { google: Boolean(data.methods?.google), password: Boolean(data.methods?.password) },
      });
    } catch {
      if (isNative()) {
        setAuth({
          checking: false,
          needsServer: true,
          serverUrl: currentServer,
          protected: true,
          authenticated: false,
          syncEnabled: false,
          authError: "Could not reach your Longform server. Check the server address or your connection.",
          methods: { google: false, password: false },
        });
      } else {
        const local = getState();
        const hasOfflineLibrary = local.channels.length > 0 || local.newsSources.length > 0;
        setAuth({
          checking: false,
          needsServer: false,
          serverUrl: currentServer,
          protected: !hasOfflineLibrary,
          authenticated: hasOfflineLibrary,
          syncEnabled: false,
          connectionError: true,
          authError: hasOfflineLibrary ? null : "Could not reach the Longform server. Check your connection and try again.",
          methods: { google: false, password: false },
        });
      }
    } finally {
      hideSplashScreen();
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") delete root.dataset.theme;
    else root.dataset.theme = theme;
    syncStatusBar(theme);
  }, [theme]);

  useEffect(() => {
    refreshAuth();
  }, [refreshAuth]);

  // If the app started offline or during a brief server restart, reconnect automatically once online.
  useEffect(() => {
    if (!auth.connectionError) return;
    const onOnline = () => {
      refreshAuth().catch(() => {});
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [auth.connectionError, refreshAuth]);

  // Native deep link handler for Google OAuth callback (longform://auth/callback?code=...)
  useEffect(() => {
    return onDeepLink(async (rawUrl) => {
      if (!rawUrl.startsWith("longform://auth/callback")) return;
      await closeAuthBrowser();
      try {
        const parsed = new URL(rawUrl);
        if (receiveYoutubeReturn(parsed.searchParams)) return;
        const authError = parsed.searchParams.get("authError");
        if (authError) {
          setAuth((a) => ({ ...a, authError }));
          return;
        }
        const code = parsed.searchParams.get("code");
        if (!code) return;
        const codeVerifier = await consumeNativePkceVerifier();
        const res = await apiFetch("/api/auth/native/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, ...(codeVerifier ? { codeVerifier } : {}) }),
        });
        if (!res.ok) {
          setAuth((a) => ({ ...a, authError: "failed" }));
          return;
        }
        const data = (await res.json()) as { token?: string; mediaToken?: string };
        if (data.token) {
          await setAuthTokens({ token: data.token, mediaToken: data.mediaToken ?? null });
        }
        await refreshAuth();
      } catch {
        setAuth((a) => ({ ...a, authError: "failed" }));
      }
    });
  }, [refreshAuth]);

  // If a session is revoked or expires mid-use, return cleanly to the sign-in screen.
  useEffect(() => {
    return onUnauthorized(async () => {
      stopCloudSync();
      await clearAuthTokens();
      setAuth((a) => (a.protected ? { ...a, authenticated: false, syncEnabled: false, email: undefined, name: undefined } : a));
    });
  }, []);

  // Back from connecting YouTube: collect the subscriptions once we know who is signed in.
  useEffect(() => {
    if (!auth.checking && auth.authenticated && importing === "loading") loadSubscriptions();
  }, [auth.checking, auth.authenticated, importing]);

  // Cloud sync lifecycle when authenticated.
  useEffect(() => {
    if (auth.checking || !auth.authenticated || !auth.syncEnabled) {
      stopCloudSync();
      return;
    }
    startCloudSync();
    return () => stopCloudSync();
  }, [auth.checking, auth.authenticated, auth.syncEnabled]);

  useEffect(() => {
    if (auth.checking || !auth.authenticated || auth.needsServer) return;
    refreshDiscoverStatus().catch(() => {});
    refreshFeeds().then(() => refreshDiscover()).catch(() => {});
    refreshNews();
    const onForeground = () => {
      refreshMediaTokenIfStale().catch(() => {});
      refreshFeeds().then(() => refreshDiscover()).catch(() => {});
      refreshNews();
      if (auth.syncEnabled) pullAndSync().catch(() => {});
    };
    const onVisible = () => {
      if (document.hidden) flushPendingSync();
      else onForeground();
    };
    const onPageHide = () => flushPendingSync();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", onPageHide);
    const stopNativeLifecycle = onAppStateChange((isActive) => {
      if (isActive) onForeground();
      else flushPendingSync();
    });
    const timer = setTimeout(() => {
      // Warm sibling tab chunks in idle time after first paint so switching tabs is instantaneous.
      const warm = () => {
        loadNews().catch(() => {});
        loadAlgorithm().catch(() => {});
        loadLibrary().catch(() => {});
        loadChannel().catch(() => {});
      };
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(warm, { timeout: 3000 });
      } else {
        warm();
      }
    }, 1200);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pagehide", onPageHide);
      stopNativeLifecycle();
    };
  }, [channelCount, newsSourceCount, auth.checking, auth.authenticated, auth.needsServer, auth.syncEnabled]);

  // Reopen with the last unfinished episode in the mini-player, paused.
  useEffect(() => {
    const { progress, feeds } = getState();
    const last = Object.values(progress).filter((p) => !p.done && p.t > 30).sort((a, b) => b.at - a.at)[0];
    if (!last) return;
    const full = feeds[last.video.channelId]?.videos.find((v) => v.id === last.video.id);
    restore(full ?? { ...last.video, seconds: last.video.seconds ?? last.d }, last.t, last.d);
  }, []);

  if (auth.checking) return null;

  if (auth.needsServer || (auth.protected && !auth.authenticated)) {
    return (
      <>
        <Lock
          methods={auth.methods}
          signup={auth.publicSignup}
          needsServer={auth.needsServer}
          serverUrl={auth.serverUrl}
          initialError={auth.authError}
          canRetry={Boolean(auth.connectionError && !auth.methods.google && !auth.methods.password)}
          onServerConnected={refreshAuth}
          onUnlocked={refreshAuth}
        />
        <Toasts />
      </>
    );
  }

  // Avoid flashing Onboarding on a fresh phone/laptop browser before initial cloud sync arrives.
  const awaitingInitialSync =
    auth.syncEnabled &&
    !channelCount &&
    !newsSourceCount &&
    sync.lastSyncedAt === null &&
    (sync.state === "idle" || sync.state === "syncing");

  if (awaitingInitialSync) {
    return (
      <div className="lock-screen">
        <div className="lock-card" style={{ textAlign: "center", justifyItems: "center" }}>
          <img className="appicon" src="/icons/icon-512.png" alt="" />
          <p className="lede" style={{ marginTop: 8 }}>Syncing your library…</p>
        </div>
      </div>
    );
  }

  const signOut = async () => {
    await flushPendingSync(); // the last few seconds of changes, while we can still save them
    stopCloudSync();
    await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    await clearAuthTokens();
    setAuth((a) => ({ ...a, authenticated: false, syncEnabled: false, email: undefined, name: undefined }));
  };

  if (importing !== "idle" || (!channelCount && !newsSourceCount && route === "feed")) {
    return (
      <>
        <Suspense fallback={null}>
          {importing !== "idle" ? (
            <YoutubeImport />
          ) : (
            <Onboarding youtubeConnect={Boolean(auth.youtubeConnect)} account={auth.email} onSignOut={auth.protected ? signOut : undefined} />
          )}
        </Suspense>
        <Toasts />
      </>
    );
  }

  const changeServer = () => {
    stopCloudSync();
    setAuth((a) => ({ ...a, needsServer: true }));
  };

  const tab = tabOf(route);
  return (
    <div className="app">
      <nav className="side-rail" aria-label="Sections">
        <a className="brand" href="#" onClick={(e) => (e.preventDefault(), navigate("feed"))}>
          <img className="brand-mark" src="/icons/icon-192.png" alt="" />
          <span className="brand-word">Longform</span>
        </a>
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab${tab === t.id ? " on" : ""}`}
            onClick={() => navigate(t.id)}
            aria-current={tab === t.id ? "page" : undefined}
          >
            <Icon name={tab === t.id ? t.active : t.icon} strong={tab === t.id} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>

      <main>
        <Suspense fallback={null}>
          {route === "feed" && <Feed />}
          {route === "news" && <News />}
          {route === "algorithm" && <Algorithm />}
          {route === "library" && (
            <Library
              account={auth.syncEnabled ? auth.name || auth.email || "Cloud sync" : undefined}
              serverUrl={auth.serverUrl}
              onSignOut={auth.protected ? signOut : undefined}
              onChangeServer={isNative() && auth.serverUrl ? changeServer : undefined}
            />
          )}
          {route === "library/channels" && <Channels youtubeConnect={Boolean(auth.youtubeConnect)} />}
          {route.startsWith("channel/") && <Channel key={route} id={route.slice("channel/".length)} />}
          {route === "library/sources" && <NewsSources />}
          {route === "library/ratings" && <Ratings />}
        </Suspense>
      </main>

      <div className="dock-fade" aria-hidden="true" />
      <MiniPlayer />
      <nav className="tabbar glass" aria-label="Sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab${tab === t.id ? " on" : ""}`}
            onClick={() => navigate(t.id)}
            aria-current={tab === t.id ? "page" : undefined}
          >
            <Icon name={tab === t.id ? t.active : t.icon} strong={tab === t.id} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
      <PlayerSheet />
      <ActionHost />
      <RatingHost />
      <Toasts />
    </div>
  );
}
