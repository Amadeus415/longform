import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RULES } from "../src/lib/filter";
import { commitRules, currentRules, getState, setState } from "../src/lib/store";

const START = Date.parse("2026-12-01T12:00:00Z");
const minutesLater = (m: number) => vi.setSystemTime(START + m * 60_000);
const edit = (patch: Partial<typeof DEFAULT_RULES>, note?: string) => commitRules({ ...currentRules(), ...patch }, note);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  setState({ history: [{ v: 1, at: START, rules: DEFAULT_RULES, changes: ["Default rules"] }] });
});
afterEach(() => vi.useRealTimers());

describe("rule history", () => {
  it("applies each change at once, and keeps a burst of them as one version", () => {
    edit({ minMinutes: 10 });
    minutesLater(1);
    edit({ maxPerChannel: 3 });
    expect(currentRules()).toMatchObject({ minMinutes: 10, maxPerChannel: 3 });
    expect(getState().history.map((h) => h.v)).toEqual([1, 2]);
    expect(getState().history[1].changes).toEqual(["Shortest: 3 min → 10 min", "Channel cap: 2/channel → 3/channel"]);

    minutesLater(30);
    edit({ minMinutes: 5 });
    expect(getState().history.map((h) => h.v)).toEqual([1, 2, 3]);
  });

  it("never rewrites the first version, and ignores changes that change nothing", () => {
    edit({ minMinutes: DEFAULT_RULES.minMinutes });
    expect(getState().history).toHaveLength(1);
    edit({ minMinutes: 10 });
    expect(getState().history[0].rules).toEqual(DEFAULT_RULES);
  });

  it("keeps the newest timestamp when an edit is undone by hand, so sync doesn't bring it back", () => {
    edit({ minMinutes: 10 });
    minutesLater(2);
    edit({ minMinutes: DEFAULT_RULES.minMinutes });
    const { history } = getState();
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({ at: START + 2 * 60_000, rules: DEFAULT_RULES, changes: ["Same as v1"] });
  });

  it("restoring always adds a version, even right after an edit", () => {
    edit({ minMinutes: 10 });
    commitRules(DEFAULT_RULES, "Restored v1");
    expect(getState().history.map((h) => [h.v, h.note])).toEqual([[1, undefined], [2, undefined], [3, "Restored v1"]]);
  });
});
