import { describe, expect, it } from "vitest";
import { pickVideoStream, type RawYtdlpFormat } from "../server/audio.ts";

describe("pickVideoStream", () => {
  const SAMPLE_FORMATS: RawYtdlpFormat[] = [
    // Audio-only (must be ignored)
    {
      format_id: "140",
      url: "https://rr1.googlevideo.com/videoplayback?itag=140&clen=5000000",
      ext: "m4a",
      protocol: "https",
      vcodec: "none",
      acodec: "mp4a.40.2",
      filesize: 5_000_000,
    },
    // HLS m3u8 (must be ignored because byte-range relay needs direct HTTPS)
    {
      format_id: "232",
      url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8",
      ext: "mp4",
      protocol: "m3u8_native",
      vcodec: "avc1.4D401F",
      acodec: "none",
      height: 720,
      fps: 30,
      filesize: 31_000_000,
    },
    // 360p H.264 MP4
    {
      format_id: "134",
      url: "https://rr1.googlevideo.com/videoplayback?itag=134&clen=8000000",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.4D401E",
      acodec: "none",
      height: 360,
      fps: 30,
      tbr: 315,
      filesize: 8_000_000,
    },
    // 720p60 H.264 MP4 (higher bandwidth than 720p30)
    {
      format_id: "298",
      url: "https://rr1.googlevideo.com/videoplayback?itag=298&clen=42000000",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.4D4020",
      acodec: "none",
      height: 720,
      fps: 60,
      tbr: 2100,
      filesize: 42_000_000,
    },
    // 720p30 H.264 MP4 (ideal for crisp slides + lower bandwidth)
    {
      format_id: "136",
      url: "https://rr1.googlevideo.com/videoplayback?itag=136&clen=25000000",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.4D401F",
      acodec: "none",
      height: 720,
      fps: 30,
      tbr: 993,
      filesize: 25_000_000,
      available_at: 1800000000,
    },
    // 720p VP9 WebM (lower compatibility than H.264 on older Safari/iOS)
    {
      format_id: "247",
      url: "https://rr1.googlevideo.com/videoplayback?itag=247&clen=16000000",
      ext: "webm",
      protocol: "https",
      vcodec: "vp9",
      acodec: "none",
      height: 720,
      fps: 30,
      tbr: 664,
      filesize: 16_000_000,
    },
    // 1080p H.264 MP4 (above 720p cap)
    {
      format_id: "137",
      url: "https://rr1.googlevideo.com/videoplayback?itag=137&clen=77000000",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.640028",
      acodec: "none",
      height: 1080,
      fps: 30,
      tbr: 3038,
      filesize: 77_000_000,
    },
  ];

  it("prefers 720p30 H.264 MP4 over 720p60, 1080p, HLS, and WebM", () => {
    const stream = pickVideoStream(SAMPLE_FORMATS, 720);
    expect(stream).toMatchObject({
      url: "https://rr1.googlevideo.com/videoplayback?itag=136&clen=25000000",
      size: 25_000_000,
      type: "video/mp4",
      height: 720,
      hasAudio: false,
      availableAt: 1800000000,
    });
  });

  it("picks 360p H.264 MP4 when maxHeight is 360", () => {
    const stream = pickVideoStream(SAMPLE_FORMATS, 360);
    expect(stream).toMatchObject({
      url: "https://rr1.googlevideo.com/videoplayback?itag=134&clen=8000000",
      size: 8_000_000,
      type: "video/mp4",
      height: 360,
      hasAudio: false,
    });
  });

  it("falls back to the smallest resolution above maxHeight if nothing fits below", () => {
    const hdOnly: RawYtdlpFormat[] = [
      {
        format_id: "137",
        url: "https://rr1.googlevideo.com/videoplayback?itag=137&clen=77000000",
        ext: "mp4",
        protocol: "https",
        vcodec: "avc1.640028",
        acodec: "none",
        height: 1080,
        fps: 30,
      },
      {
        format_id: "400",
        url: "https://rr1.googlevideo.com/videoplayback?itag=400&clen=120000000",
        ext: "mp4",
        protocol: "https",
        vcodec: "avc1.640032",
        acodec: "none",
        height: 1440,
        fps: 30,
      },
    ];
    const stream = pickVideoStream(hdOnly, 720);
    expect(stream?.height).toBe(1080);
    expect(stream?.size).toBe(77_000_000);
  });

  it("falls back to WebM if no MP4 streams exist and reads clen when filesize is omitted", () => {
    const webmOnly: RawYtdlpFormat[] = [
      {
        format_id: "247",
        url: "https://rr1.googlevideo.com/videoplayback?itag=247&clen=16500000",
        ext: "webm",
        protocol: "https",
        vcodec: "vp9",
        acodec: "none",
        height: 720,
      },
    ];
    const stream = pickVideoStream(webmOnly, 720);
    expect(stream).toMatchObject({
      size: 16_500_000,
      type: "video/webm",
      height: 720,
    });
  });

  it("returns null when no playable direct HTTPS video formats exist", () => {
    expect(pickVideoStream([], 720)).toBeNull();
    expect(pickVideoStream(undefined, 720)).toBeNull();
    expect(
      pickVideoStream(
        [
          {
            format_id: "232",
            url: "https://manifest.googlevideo.com/index.m3u8",
            ext: "mp4",
            protocol: "m3u8_native",
            vcodec: "avc1.4D401F",
            height: 720,
            filesize: 10_000_000,
          },
        ],
        720,
      ),
    ).toBeNull();
  });
});
