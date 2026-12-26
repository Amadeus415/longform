import { describe, expect, it } from "vitest";
import {
  activeChapterIndex,
  chapterDuration,
  chapterProgress,
  formatSectionSpan,
  normalizeChapters,
  parseChapters,
} from "../src/lib/chapters";
import { extractYoutubeChapters } from "../server/youtube";

describe("parseChapters", () => {
  it("reads timestamps at the start of lines", () => {
    const description = `Thanks for watching!

TIMESTAMPS:
0:00 - Introduction
(12:30) Scaling laws
1:04:20 — The future of AI
1:59:59 Outro`;
    expect(parseChapters(description)).toEqual([
      [0, "Introduction"],
      [750, "Scaling laws"],
      [3860, "The future of AI"],
      [7199, "Outro"],
    ]);
  });

  it("reads timestamps at the end of lines", () => {
    expect(parseChapters("Intro 0:00\nPart one - 5:10\nPart two (10:00)")).toEqual([
      [0, "Intro"],
      [310, "Part one"],
      [600, "Part two"],
    ]);
  });

  it("reads range timestamps, bullets, numbering, arrows, and bold markdown", () => {
    const description = `
1. (0:00 - 2:15) Intro & Context
- **02:15–08:40** Core Architecture
▸ 8:40 -> Deep Dive
• 15:00 to 21:00 Benchmarks
Conclusion (21:00 - 24:30)
`;
    expect(parseChapters(description)).toEqual([
      [0, "Intro & Context"],
      [135, "Core Architecture"],
      [520, "Deep Dive"],
      [900, "Benchmarks"],
      [1260, "Conclusion"],
    ]);
  });

  it("rejects invalid clock values like 12:99", () => {
    expect(parseChapters("0:00 Intro\n12:99 Bad\n1:65:00 Worse\n20:00 End")).toEqual([]);
  });

  it("needs at least three ascending chapters", () => {
    expect(parseChapters("0:00 Intro\n5:00 End")).toEqual([]);
    expect(parseChapters("0:00 A\n5:00 B\n3:00 C\n9:00 D")).toEqual([[0, "A"], [300, "B"], [540, "D"]]);
  });

  it("stays fast on divider lines and long runs of spaces", () => {
    const divider = "-".repeat(47); // from a real description that froze the server
    const started = performance.now();
    expect(parseChapters([divider, "0:00 Intro", "*".repeat(200), "5:00 Middle", `x${" ".repeat(4000)}y`, "9:00 End"].join("\n"))).toEqual([
      [0, "Intro"],
      [300, "Middle"],
      [540, "End"],
    ]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("ignores timestamps in the middle of sentences", () => {
    expect(parseChapters("We recorded this at 10:30 in the morning\nAnd again at 11:45 and 12:00")).toEqual([]);
  });
});

describe("chapter helpers", () => {
  const chapters: [number, string][] = [
    [0, "Intro"],
    [120, "Architecture"],
    [600, "Benchmarks"],
  ];

  it("finds active chapter index with binary search", () => {
    expect(activeChapterIndex([], 10)).toBe(-1);
    expect(activeChapterIndex(chapters, 0)).toBe(0);
    expect(activeChapterIndex(chapters, 119.4)).toBe(0);
    expect(activeChapterIndex(chapters, 120)).toBe(1);
    expect(activeChapterIndex(chapters, 599.6)).toBe(2); // +0.5s tolerance
    expect(activeChapterIndex(chapters, 900)).toBe(2);
  });

  it("computes chapter duration, progress, and concise labels", () => {
    expect(chapterDuration(chapters, 0, 1000)).toBe(120);
    expect(chapterDuration(chapters, 1, 1000)).toBe(480);
    expect(chapterDuration(chapters, 2, 1000)).toBe(400);

    expect(chapterProgress(chapters, 0, 60, 1000)).toBeCloseTo(0.5);
    expect(chapterProgress(chapters, 2, 800, 1000)).toBeCloseTo(0.5);
    expect(chapterProgress(chapters, 2, 1200, 1000)).toBe(1);

    expect(formatSectionSpan(42)).toBe("42s");
    expect(formatSectionSpan(240)).toBe("4m");
    expect(formatSectionSpan(3900)).toBe("1h 5m");
  });

  it("normalizes and filters out-of-range chapters", () => {
    expect(
      normalizeChapters(
        [
          [0, "  Intro "],
          [100, ""],
          [100, "Mid"],
          [100, "Duplicate timestamp"],
          [500, "Beyond end"],
        ],
        400,
      ),
    ).toEqual([
      [0, "Intro"],
      [100, "Mid"],
    ]);
  });
});

describe("extractYoutubeChapters", () => {
  it("prefers creator DESCRIPTION_CHAPTERS over AUTO_CHAPTERS in player_overlays", () => {
    const info = {
      basic_info: { duration: 1200 },
      player_overlays: {
        decorated_player_bar: {
          player_bar: {
            markers_map: [
              {
                marker_key: "AUTO_CHAPTERS",
                value: {
                  chapters: [
                    { title: { text: "Auto 1" }, time_range_start_millis: 0 },
                    { title: { text: "Auto 2" }, time_range_start_millis: 300_000 },
                  ],
                },
              },
              {
                marker_key: "DESCRIPTION_CHAPTERS",
                value: {
                  chapters: [
                    { title: { text: "Intro" }, time_range_start_millis: 0 },
                    { title: { text: "Main" }, time_range_start_millis: 180_000 },
                    { title: { text: "Outro" }, time_range_start_millis: 900_000 },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    expect(extractYoutubeChapters(info)).toEqual({
      source: "youtube",
      chapters: [
        [0, "Intro"],
        [180, "Main"],
        [900, "Outro"],
      ],
    });
  });

  it("extracts YouTube AUTO_CHAPTERS when creator chapters are absent", () => {
    const info = {
      basic_info: { duration: 600 },
      player_overlays: {
        decorated_player_bar: {
          player_bar: {
            markers_map: [
              {
                marker_key: "AUTO_CHAPTERS",
                value: {
                  chapters: [
                    { title: { toString: () => "Opening" }, time_range_start_millis: 0 },
                    { title: { toString: () => "Demonstration" }, time_range_start_millis: 120_000 },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    expect(extractYoutubeChapters(info)).toEqual({
      source: "auto",
      chapters: [
        [0, "Opening"],
        [120, "Demonstration"],
      ],
    });
  });

  it("falls back to engagement_panels MacroMarkersList and then description", () => {
    const fromPanel = {
      basic_info: { duration: 900 },
      engagement_panels: [
        {
          content: {
            contents: [
              { title: { text: "Part 1" }, on_tap_endpoint: { payload: { startTimeSeconds: 0 } } },
              { title: { text: "Part 2" }, time_description: { text: "5:00" } },
            ],
          },
        },
      ],
    };
    expect(extractYoutubeChapters(fromPanel)).toEqual({
      source: "youtube",
      chapters: [
        [0, "Part 1"],
        [300, "Part 2"],
      ],
    });

    const fromDesc = {
      basic_info: {
        duration: 900,
        short_description: "0:00 Start\n3:00 Middle\n7:00 End",
      },
    };
    expect(extractYoutubeChapters(fromDesc)).toEqual({
      source: "description",
      chapters: [
        [0, "Start"],
        [180, "Middle"],
        [420, "End"],
      ],
    });
  });
});
