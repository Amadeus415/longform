import { App as CapApp } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { Haptics, ImpactStyle } from "@capacitor/haptics";
import { Preferences } from "@capacitor/preferences";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar, Style } from "@capacitor/status-bar";

export function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

export function nativePlatform(): "ios" | "android" | "web" {
  const p = Capacitor.getPlatform();
  return p === "ios" || p === "android" ? p : "web";
}

/** Only permit http(s) URLs for external links so malicious feed content can never open javascript: URIs. */
export function safeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  const safe = safeHttpUrl(url);
  if (!safe) return;
  if (isNative()) {
    try {
      await Browser.open({ url: safe, presentationStyle: "popover" });
      return;
    } catch {}
  }
  window.open(safe, "_blank", "noopener,noreferrer");
}

export async function openAuthBrowser(url: string): Promise<void> {
  if (isNative()) {
    await Browser.open({ url, presentationStyle: "fullscreen" });
    return;
  }
  location.href = url;
}

export async function closeAuthBrowser(): Promise<void> {
  if (!isNative()) return;
  try {
    await Browser.close();
  } catch {}
}

let lastHandledLaunchUrl: string | null = null;

export function onDeepLink(handler: (url: string) => void): () => void {
  if (!isNative()) return () => {};
  let removed = false;
  const handlePromise = CapApp.addListener("appUrlOpen", (event) => {
    if (!removed && event.url) handler(event.url);
  });
  CapApp.getLaunchUrl()
    .then((launch) => {
      if (!removed && launch?.url && launch.url !== lastHandledLaunchUrl) {
        lastHandledLaunchUrl = launch.url;
        handler(launch.url);
      }
    })
    .catch(() => {});
  return () => {
    removed = true;
    handlePromise.then((h) => h.remove()).catch(() => {});
  };
}

export function onAppStateChange(handler: (isActive: boolean) => void): () => void {
  if (!isNative()) return () => {};
  let removed = false;
  const handlePromise = CapApp.addListener("appStateChange", ({ isActive }) => {
    if (!removed) handler(isActive);
  });
  return () => {
    removed = true;
    handlePromise.then((h) => h.remove()).catch(() => {});
  };
}

export async function syncStatusBar(theme: "auto" | "light" | "dark"): Promise<void> {
  if (!isNative()) return;
  try {
    const style = theme === "dark" ? Style.Dark : theme === "light" ? Style.Light : Style.Default;
    await StatusBar.setStyle({ style });
  } catch {}
}

/** Export a text file on web (<a download>) or native iOS/Android (native Share Sheet with clipboard fallback). */
export async function exportTextFile(filename: string, content: string, mime: string): Promise<"shared" | "copied" | "downloaded" | "cancelled"> {
  if (isNative()) {
    try {
      const file = new File([content], filename, { type: mime });
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: filename });
          return "shared";
        }
        await navigator.share({ title: filename, text: content });
        return "shared";
      }
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") return "cancelled";
    }
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
        return "copied";
      }
    } catch {}
  }
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  Object.assign(document.createElement("a"), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "downloaded";
}

export async function hideSplashScreen(): Promise<void> {
  if (!isNative()) return;
  try {
    await SplashScreen.hide();
  } catch {}
}

export function haptic(kind: "light" | "medium" = "light"): void {
  if (!isNative()) return;
  Haptics.impact({ style: kind === "medium" ? ImpactStyle.Medium : ImpactStyle.Light }).catch(() => {});
}

export async function prefGet(key: string): Promise<string | null> {
  if (isNative()) {
    try {
      const { value } = await Preferences.get({ key });
      return value ?? null;
    } catch {}
  }
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export async function prefSet(key: string, value: string): Promise<void> {
  if (isNative()) {
    try {
      await Preferences.set({ key, value });
      return;
    } catch {}
  }
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export async function prefRemove(key: string): Promise<void> {
  if (isNative()) {
    try {
      await Preferences.remove({ key });
      return;
    } catch {}
  }
  try {
    localStorage.removeItem(key);
  } catch {}
}
