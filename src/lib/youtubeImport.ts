import { useSyncExternalStore } from "react";
import { apiFetch, apiUrl, consumeNativePkceVerifier, createNativePkce } from "./api";
import { isNative, openAuthBrowser } from "./native";
import type { ImportedChannel } from "./types";

// Bringing YouTube subscriptions over: leave for Google, come back with a one-time code, swap it for the list, choose.

export type ImportError = "cancelled" | "expired" | "unavailable" | "failed";
type ImportState =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "choose"; channels: ImportedChannel[] }
  | { step: "error"; error: ImportError };

let state: ImportState = { step: "idle" };
let code: string | null = null;
const listeners = new Set<() => void>();

function setImport(next: ImportState): void {
  state = next;
  listeners.forEach((l) => l());
}

export function useYoutubeImport(): ImportState {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => state);
}

/** Send someone to Google to approve read-only access. `chooseAccount` offers accounts other than the signed-in one. */
export async function connectYoutube(chooseAccount = false): Promise<void> {
  const params = new URLSearchParams();
  if (chooseAccount) params.set("account", "choose");
  if (isNative()) {
    params.set("client", "native");
    const pkce = await createNativePkce();
    if (pkce) params.set("code_challenge", pkce.challenge);
  }
  await openAuthBrowser(apiUrl(`/api/auth/youtube?${params}`)).catch(() => setImport({ step: "error", error: "failed" }));
}

/** Notice a return from Google, in the page address (web) or a deep link (native). True when there was one. */
export function receiveYoutubeReturn(params: URLSearchParams): boolean {
  const error = params.get("youtubeError");
  const received = params.get("youtube");
  if (error) {
    setImport({ step: "error", error: error === "cancelled" || error === "expired" || error === "unavailable" ? error : "failed" });
    return true;
  }
  if (!received) return false;
  code = received;
  setImport({ step: "loading" });
  return true;
}

/** Swap the code for the list. Safe to call again: each code is used once. */
export async function loadSubscriptions(): Promise<void> {
  if (!code) return;
  const received = code;
  code = null;
  try {
    const codeVerifier = isNative() ? await consumeNativePkceVerifier() : null;
    const res = await apiFetch("/api/me/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: received, ...(codeVerifier ? { codeVerifier } : {}) }),
    });
    if (!res.ok) return setImport({ step: "error", error: res.status === 410 ? "expired" : "failed" });
    const { channels } = (await res.json()) as { channels: ImportedChannel[] };
    setImport({ step: "choose", channels });
  } catch {
    setImport({ step: "error", error: "failed" });
  }
}

export function closeYoutubeImport(): void {
  setImport({ step: "idle" });
}

// Read the return before the first paint, and take the used-up code out of the address bar.
if (typeof location !== "undefined") {
  const params = new URLSearchParams(location.search);
  if (receiveYoutubeReturn(params)) {
    params.delete("youtube");
    params.delete("youtubeError");
    const rest = params.toString();
    history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  }
}
