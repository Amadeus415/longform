import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("starts a second person on the same browser with an empty library, and keeps the first person's on return visits", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  });
  const { addChannels, claimLibrary, getState } = await import("../src/lib/store");

  // Channels followed before signing in belong to whoever signs in first.
  addChannels([{ id: "UCSHZKyawb77ixDdsGog4iWA", title: "Lex Fridman" }]);
  expect(claimLibrary("alice")).toBe(false);
  expect(claimLibrary("alice")).toBe(false);
  expect(getState().channels).toHaveLength(1);

  expect(claimLibrary("bob")).toBe(true);
  expect(getState().channels).toEqual([]);
  expect(JSON.parse(saved.get("longform.channels")!)).toEqual([]);
});
