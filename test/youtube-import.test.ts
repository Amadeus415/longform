import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../server/app";
import { createSessionToken } from "../server/auth";
import { resetDbForTests, upsertUser } from "../server/db";
import { YOUTUBE_SCOPE } from "../server/subscriptions";

const ENV = {
  GOOGLE_CLIENT_ID: "client-123",
  GOOGLE_CLIENT_SECRET: "secret-xyz",
  SESSION_SECRET: "import-test-secret",
  ALLOW_PUBLIC_SIGNUP: "true",
  PUBLIC_URL: "https://longform.example",
  APP_PASSWORD: undefined,
};
const TOKEN = "google-access-token";
const channel = (n: number) => `UC${String(n).padStart(22, "0")}`;

let granted: string;
let subscriptions: () => Response;
let youtubeCalls: URL[];

beforeEach(() => {
  resetDbForTests(":memory:");
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.spyOn(console, "error").mockImplementation(() => {});
  granted = YOUTUBE_SCOPE;
  youtubeCalls = [];
  subscriptions = () => Response.json({ items: [item(1)] });
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: TOKEN, scope: granted });
    if (url.pathname === "/youtube/v3/subscriptions") {
      youtubeCalls.push(url);
      return subscriptions();
    }
    throw new Error(`Unexpected request to ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function item(n: number) {
  return { snippet: { title: `Channel ${n}`, resourceId: { channelId: channel(n) }, thumbnails: { default: { url: `https://yt3.ggpht.com/${n}=s88-c` } } } };
}

function signIn(name: string): string {
  const email = `${name}@example.com`;
  upsertUser({ id: `google:${name}`, email, role: "user" });
  return `longform_session=${createSessionToken(undefined, email, { uid: `google:${name}`, role: "user" })}`;
}

/** Tap Connect, approve at Google, and return where the browser ends up. */
async function connect(session: string, { query = "", returnAs = session, google = "code=ok" } = {}) {
  const start = await app.request(`/api/auth/youtube${query}`, { headers: { Cookie: session } });
  const consent = new URL(start.headers.get("location")!, "https://longform.example");
  const oauth = (start.headers.get("set-cookie") ?? "").split(";")[0];
  const back = await app.request(`/api/auth/google/callback?${google}&state=${consent.searchParams.get("state")}`, {
    headers: { Cookie: `${returnAs}; ${oauth}` },
  });
  return { consent, landing: new URL(back.headers.get("location")!, "https://longform.example"), response: back };
}

function collect(session: string, code: string | null, codeVerifier?: string) {
  return app.request("/api/me/subscriptions", {
    method: "POST",
    headers: { Cookie: session, "Content-Type": "application/json" },
    body: JSON.stringify({ code, codeVerifier }),
  });
}

describe("bringing YouTube subscriptions over", () => {
  it("asks only for read-only YouTube access, for the account already signed in", async () => {
    const { consent } = await connect(signIn("alice"));
    expect(consent.host).toBe("accounts.google.com");
    expect(consent.searchParams.get("scope")).toBe(YOUTUBE_SCOPE);
    expect(consent.searchParams.get("login_hint")).toBe("alice@example.com");
    expect(consent.searchParams.get("redirect_uri")).toBe("https://longform.example/api/auth/google/callback");

    const other = await connect(signIn("alice"), { query: "?account=choose" });
    expect(other.consent.searchParams.get("login_hint")).toBeNull();
    expect(other.consent.searchParams.get("prompt")).toBe("select_account");
  });

  it("collects every page of subscriptions once, without exposing Google's token", async () => {
    const alice = signIn("alice");
    subscriptions = () =>
      youtubeCalls.length === 1
        ? Response.json({ nextPageToken: "p2", items: [item(1), item(2), { snippet: { title: "broken" } }] })
        : Response.json({ items: [item(2), item(3)] });
    const { landing, response } = await connect(alice);
    expect(youtubeCalls.map((u) => u.searchParams.get("pageToken"))).toEqual([null, "p2"]);
    expect(JSON.stringify([...response.headers])).not.toContain(TOKEN);
    expect(response.headers.get("set-cookie")).not.toContain("longform_session=");

    const first = await collect(alice, landing.searchParams.get("youtube"));
    expect(first.status).toBe(200);
    const { channels } = (await first.json()) as { channels: { id: string; title: string }[] };
    expect(channels.map((c) => c.id)).toEqual([channel(1), channel(2), channel(3)]);
    expect((await collect(alice, landing.searchParams.get("youtube"))).status).toBe(410);
  });

  it("never gives one person's subscriptions to another", async () => {
    const alice = signIn("alice");
    const mallory = signIn("mallory");
    const { landing } = await connect(alice);
    expect((await collect("", landing.searchParams.get("youtube"))).status).toBe(401);
    expect((await collect(mallory, landing.searchParams.get("youtube"))).status).toBe(410);

    const switched = await connect(alice, { returnAs: mallory });
    expect(switched.landing.searchParams.get("youtubeError")).toBe("expired");
  });

  it("gives a native app its list only with the matching PKCE verifier", async () => {
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = `?client=native&code_challenge=${challenge}`;
    const alice = signIn("alice");
    const stolen = await connect("", { query });
    expect(stolen.landing.protocol).toBe("longform:");
    expect((await collect(alice, stolen.landing.searchParams.get("youtube"), "wrong")).status).toBe(410);
    const { landing } = await connect("", { query });
    expect((await collect(alice, landing.searchParams.get("youtube"), verifier)).status).toBe(200);
    // Without a challenge there is nobody to give the list to, so Google is never opened.
    expect((await connect("", { query: "?client=native" })).consent.searchParams.get("youtubeError")).toBe("expired");
  });

  it("explains a refusal, an unticked box, an empty account, and a missing API", async () => {
    const alice = signIn("alice");
    const outcome = async (options = {}) => (await connect(alice, options)).landing.searchParams.get("youtubeError");
    expect(await outcome({ google: "error=access_denied" })).toBe("cancelled");
    granted = "openid";
    expect(await outcome()).toBe("cancelled");
    expect(youtubeCalls).toHaveLength(0);
    granted = YOUTUBE_SCOPE;
    subscriptions = () => Response.json({ error: { errors: [{ reason: "accessNotConfigured" }] } }, { status: 403 });
    expect(await outcome()).toBe("unavailable");
    subscriptions = () => new Response("", { status: 500 });
    expect(await outcome()).toBe("failed");

    subscriptions = () => Response.json({ error: {} }, { status: 404 });
    const { landing } = await connect(alice);
    expect(await (await collect(alice, landing.searchParams.get("youtube"))).json()).toEqual({ channels: [] });
  });

  it("offers the connection only where Google is set up and people sign in", async () => {
    const offered = async () => ((await (await app.request("/api/auth/status")).json()) as { youtubeConnect: boolean }).youtubeConnect;
    expect(await offered()).toBe(true);
    vi.stubEnv("ALLOW_PUBLIC_SIGNUP", "false");
    vi.stubEnv("ALLOWED_EMAILS", "");
    expect(await offered()).toBe(false);
    vi.stubEnv("APP_PASSWORD", "passcode");
    expect(await offered()).toBe(true);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
    expect(await offered()).toBe(false);
  });
});
