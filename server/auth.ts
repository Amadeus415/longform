import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { consumeNativeAuthCode, createNativeAuthCode, getUserById, isDbReady, upsertUser, type UserRole } from "./db.ts";
import { YOUTUBE_SCOPE, fetchSubscriptions, holdSubscriptions, type ImportOwner } from "./subscriptions.ts";

const COOKIE_NAME = "longform_session";
const OAUTH_COOKIE = "longform_oauth";
const SESSION_TTL_SEC = 90 * 24 * 60 * 60; // 90 days for personal phone PWA & mobile app
const MEDIA_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours, scoped strictly to media endpoints
const OAUTH_TTL_SEC = 10 * 60; // 10 minutes
const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 10;
const NATIVE_CALLBACK_SCHEME = "longform://auth/callback";

type AttemptBucket = { count: number; resetAt: number };
const attempts = new Map<string, AttemptBucket>();

export type SessionInfo = {
  uid: string;
  exp: number;
  tv?: number;
  email?: string;
  name?: string;
  role?: UserRole;
};

type MediaTokenInfo = {
  uid: string;
  exp: number;
  tv?: number;
  email?: string;
};

function allowedEmails(): Set<string> {
  const raw = process.env.ALLOWED_EMAILS ?? "";
  return new Set(
    raw
      .split(/[,\s]+/)
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.includes("@")),
  );
}

function adminEmails(): Set<string> {
  const raw = process.env.ADMIN_EMAILS ?? "";
  const explicit = raw
    .split(/[,\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
  if (explicit.length) return new Set(explicit);
  // Default: everyone on ALLOWED_EMAILS has owner role when in private allowlist mode.
  return allowedEmails();
}

export function isPublicSignupEnabled(): boolean {
  return process.env.ALLOW_PUBLIC_SIGNUP?.trim().toLowerCase() === "true";
}

export function isAllowedEmail(email: string | undefined): boolean {
  if (!email) return false;
  if (isPublicSignupEnabled()) return true;
  return allowedEmails().has(email.trim().toLowerCase());
}

export function isPasswordAuthEnabled(): boolean {
  return Boolean(process.env.APP_PASSWORD?.trim());
}

export function isGoogleAuthEnabled(): boolean {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() &&
      process.env.GOOGLE_CLIENT_SECRET?.trim() &&
      (allowedEmails().size > 0 || isPublicSignupEnabled()),
  );
}

/** Importing YouTube subscriptions uses the same Google client as sign-in, and also works next to a passcode. */
export function isYoutubeConnectEnabled(): boolean {
  return isAuthEnabled() && Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

export function isAuthEnabled(): boolean {
  return isGoogleAuthEnabled() || isPasswordAuthEnabled();
}

/**
 * Says what is missing when Google sign-in is only half set up and nothing else protects the server.
 * Without this, a forgotten variable would quietly leave the server open to everyone.
 */
export function incompleteAuthError(): string | null {
  const id = process.env.GOOGLE_CLIENT_ID?.trim();
  const secret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (isAuthEnabled() || (!id && !secret)) return null;
  const missing = [
    !id && "GOOGLE_CLIENT_ID",
    !secret && "GOOGLE_CLIENT_SECRET",
    !allowedEmails().size && !isPublicSignupEnabled() && "ALLOWED_EMAILS (or ALLOW_PUBLIC_SIGNUP=true)",
  ].filter(Boolean);
  return `Google sign-in is only half set up. Set ${missing.join(" and ")}, or remove the GOOGLE_* variables to run without sign-in.`;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function verifyPassword(candidate: string, expected = process.env.APP_PASSWORD ?? ""): boolean {
  const cleanExpected = expected.trim();
  if (!cleanExpected || typeof candidate !== "string") return false;
  return timingSafeEqual(sha256(candidate), sha256(cleanExpected));
}

let warnedMissingSessionSecret = false;
const derivedPasswordKeys = new Map<string, Buffer>();

function signingKey(purpose: string): Buffer {
  const strongSecret = process.env.SESSION_SECRET?.trim() || process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  if (strongSecret) {
    return createHash("sha256").update(`longform:${purpose}:v1:${strongSecret}`, "utf8").digest();
  }
  const pw = process.env.APP_PASSWORD?.trim() || "";
  if (pw) {
    if (process.env.NODE_ENV === "production" && !warnedMissingSessionSecret) {
      warnedMissingSessionSecret = true;
      console.warn(
        "[auth] WARNING: SESSION_SECRET is unset; stretching APP_PASSWORD with scrypt. Set a random 32-byte SESSION_SECRET in production.",
      );
    }
    const cacheKey = `${purpose}:${pw}`;
    let key = derivedPasswordKeys.get(cacheKey);
    if (!key) {
      key = scryptSync(pw, `longform:${purpose}:scrypt:v1`, 32);
      if (derivedPasswordKeys.size > 16) derivedPasswordKeys.clear();
      derivedPasswordKeys.set(cacheKey, key);
    }
    return key;
  }
  return createHash("sha256").update(`longform:${purpose}:v1:`, "utf8").digest();
}

function signPayload(payload: object, purpose: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", signingKey(purpose)).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyPayload<T>(token: string | undefined, purpose: string): T | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;

  const expected = createHmac("sha256", signingKey(purpose)).update(encoded).digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function createSessionToken(
  nowSec = Math.floor(Date.now() / 1000),
  email?: string,
  extra?: { uid?: string; name?: string; role?: UserRole; tv?: number },
): string {
  const cleanEmail = email?.trim().toLowerCase();
  const uid = extra?.uid || (cleanEmail ? `email:${cleanEmail}` : "owner");
  const tv = extra?.tv ?? (isDbReady() ? getUserById(uid)?.tokenVersion ?? 1 : 1);
  const payload: SessionInfo = {
    uid,
    exp: nowSec + SESSION_TTL_SEC,
    tv,
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(extra?.name ? { name: extra.name } : {}),
    ...(extra?.role ? { role: extra.role } : {}),
  };
  return signPayload(payload, "session");
}

function isTokenVersionCurrent(uid: string, tokenTv: number | undefined): boolean {
  if (!isDbReady()) return true;
  const user = getUserById(uid);
  if (!user) return true;
  // Tokens minted before revocation have tv=1 (or omitted); any bump (tv >= 2) immediately invalidates older tokens!
  return (tokenTv ?? 1) === user.tokenVersion;
}

export function readSessionToken(token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): SessionInfo | null {
  if (!isAuthEnabled()) return null;
  const payload = verifyPayload<Partial<SessionInfo>>(token, "session");
  if (!payload || typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  // If Google allowlist is active (and public signup is off) and session belongs to an email, ensure it is still allowed.
  if (payload.email && isGoogleAuthEnabled() && !isAllowedEmail(payload.email)) return null;
  // If only Google auth is enabled (no password fallback), require an allowed email in the session.
  if (!isPasswordAuthEnabled() && (!payload.email || !isAllowedEmail(payload.email))) return null;
  const uid = typeof payload.uid === "string" && payload.uid ? payload.uid : payload.email ? `email:${payload.email}` : "owner";
  if (!isTokenVersionCurrent(uid, payload.tv)) return null;
  return {
    uid,
    exp: payload.exp,
    ...(typeof payload.tv === "number" ? { tv: payload.tv } : {}),
    ...(payload.email ? { email: payload.email } : {}),
    ...(payload.name ? { name: payload.name } : {}),
    ...(payload.role ? { role: payload.role } : {}),
  };
}

export function verifySessionToken(token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return readSessionToken(token, nowSec) !== null;
}

/** Short-lived token scoped strictly to media endpoints (/api/audio/*, /api/avatar/*, /api/news/avatar) for native <audio>/<img>. */
export function createMediaToken(session: Pick<SessionInfo, "uid" | "email" | "tv">, nowSec = Math.floor(Date.now() / 1000)): string {
  const tv = session.tv ?? (isDbReady() ? getUserById(session.uid)?.tokenVersion ?? 1 : 1);
  const payload: MediaTokenInfo = {
    uid: session.uid,
    exp: nowSec + MEDIA_TOKEN_TTL_SEC,
    tv,
    ...(session.email ? { email: session.email } : {}),
  };
  return signPayload(payload, "media");
}

export function readMediaToken(token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): MediaTokenInfo | null {
  if (!isAuthEnabled()) return null;
  const payload = verifyPayload<MediaTokenInfo>(token, "media");
  if (!payload || typeof payload.exp !== "number" || payload.exp <= nowSec || !payload.uid) return null;
  if (payload.email && isGoogleAuthEnabled() && !isAllowedEmail(payload.email)) return null;
  if (!isPasswordAuthEnabled() && (!payload.email || !isAllowedEmail(payload.email))) return null;
  if (!isTokenVersionCurrent(payload.uid, payload.tv)) return null;
  return payload;
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

function bearerToken(c: Context): string | undefined {
  const header = c.req.header("authorization");
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim();
}

export function getSession(c: Context): SessionInfo | null {
  if (!isAuthEnabled()) return null;
  const bearer = bearerToken(c);
  if (bearer) {
    const parsed = readSessionToken(bearer);
    if (parsed) return parsed;
  }
  return readSessionToken(parseCookie(c.req.header("cookie"), COOKIE_NAME));
}

function isMediaPath(path: string): boolean {
  return (
    path.startsWith("/api/audio/") ||
    /^\/api\/video\/[\w-]{11}\/stream$/.test(path) ||
    path.startsWith("/api/avatar/") ||
    path === "/api/news/avatar" ||
    path === "/api/news/image"
  );
}

export function isAuthenticated(c: Context): boolean {
  if (!isAuthEnabled()) return true;
  if (getSession(c) !== null) return true;
  if (isMediaPath(c.req.path)) {
    const mt = c.req.query("mt");
    if (mt && readMediaToken(mt) !== null) return true;
  }
  return false;
}

function isSecureRequest(c: Context): boolean {
  const proto = c.req.header("x-forwarded-proto");
  if (proto) return proto.split(",")[0].trim() === "https";
  return c.req.url.startsWith("https://") || process.env.NODE_ENV === "production";
}

function cookieString(c: Context, name: string, value: string, maxAgeSec: number): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${maxAgeSec}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(isSecureRequest(c) ? ["Secure"] : []),
  ].join("; ");
}

export function setSessionCookie(c: Context, email?: string, extra?: { uid?: string; name?: string; role?: UserRole; tv?: number }): string {
  const token = createSessionToken(Math.floor(Date.now() / 1000), email, extra);
  c.header("Set-Cookie", cookieString(c, COOKIE_NAME, token, SESSION_TTL_SEC), { append: true });
  return token;
}

export function clearSessionCookie(c: Context): void {
  c.header("Set-Cookie", cookieString(c, COOKIE_NAME, "", 0), { append: true });
}

// ---------- Google OAuth 2.0 + PKCE (Web + Native Mobile) ----------

type OAuthState = {
  state: string;
  verifier: string;
  client: "web" | "native";
  nativeChallenge?: string;
  /** Set when this trip to Google is to copy YouTube subscriptions, not to sign in. */
  youtubeFor?: ImportOwner;
  exp: number;
};

function oauthCallbackUrl(c: Context): string {
  const explicit = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (explicit) return `${explicit}/api/auth/google/callback`;
  const host = c.req.header("x-forwarded-host") || c.req.header("host");
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0].trim() || (c.req.url.startsWith("https://") ? "https" : "http");
  if (host) return `${proto}://${host}/api/auth/google/callback`;
  return new URL("/api/auth/google/callback", c.req.url).toString();
}

function authErrorRedirect(c: Context, code: string, client: "web" | "native"): Response {
  const target = client === "native" ? `${NATIVE_CALLBACK_SCHEME}?authError=${encodeURIComponent(code)}` : `/?authError=${encodeURIComponent(code)}`;
  return c.redirect(target, 302);
}

function nativeChallengeFrom(c: Context): string | undefined {
  const raw = c.req.query("code_challenge")?.trim();
  return raw && /^[A-Za-z0-9_-]{32,128}$/.test(raw) ? raw : undefined;
}

export function startGoogleAuth(c: Context): Response {
  const client: "web" | "native" = c.req.query("client") === "native" ? "native" : "web";
  if (!isGoogleAuthEnabled()) return authErrorRedirect(c, "unavailable", client);
  const nativeChallenge = client === "native" ? nativeChallengeFrom(c) : undefined;
  return redirectToGoogle(
    c,
    { client, ...(nativeChallenge ? { nativeChallenge } : {}) },
    { scope: "openid email profile", prompt: "select_account" },
  );
}

function youtubeRedirect(c: Context, client: "web" | "native", param: "youtube" | "youtubeError", value: string): Response {
  return c.redirect(`${client === "native" ? NATIVE_CALLBACK_SCHEME : "/"}?${param}=${encodeURIComponent(value)}`, 302);
}

/**
 * Ask Google for read-only YouTube access. Kept apart from sign-in so people are asked only when they choose to
 * connect, and so saying no never costs them their account.
 */
export function startYoutubeConnect(c: Context): Response {
  const client: "web" | "native" = c.req.query("client") === "native" ? "native" : "web";
  if (!isYoutubeConnectEnabled()) return youtubeRedirect(c, client, "youtubeError", "unavailable");
  // The system browser a native app opens has no session, so there the app proves itself later with its PKCE verifier.
  const session = getSession(c);
  const challenge = nativeChallengeFrom(c);
  const youtubeFor: ImportOwner | null = client === "native" ? (challenge ? { challenge } : null) : session ? { uid: session.uid } : null;
  if (!youtubeFor) return youtubeRedirect(c, client, "youtubeError", "expired");
  // Skip the account chooser for the account they signed in with, unless they asked to use another one.
  const email = c.req.query("account") === "choose" ? undefined : session?.email;
  return redirectToGoogle(c, { client, youtubeFor }, { scope: YOUTUBE_SCOPE, ...(email ? { login_hint: email } : { prompt: "select_account" }) });
}

function redirectToGoogle(c: Context, saved: Omit<OAuthState, "state" | "verifier" | "exp">, query: Record<string, string>): Response {
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const oauthToken = signPayload(
    {
      ...saved,
      state,
      verifier,
      exp: Math.floor(Date.now() / 1000) + OAUTH_TTL_SEC,
    } satisfies OAuthState,
    "oauth",
  );

  c.header("Cache-Control", "no-store");
  c.header("Set-Cookie", cookieString(c, OAUTH_COOKIE, oauthToken, OAUTH_TTL_SEC), { append: true });

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
    redirect_uri: oauthCallbackUrl(c),
    response_type: "code",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...query,
  });
  return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, 302);
}

export async function finishGoogleAuth(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const saved = verifyPayload<OAuthState>(parseCookie(c.req.header("cookie"), OAUTH_COOKIE), "oauth");
  const client: "web" | "native" = saved?.client === "native" ? "native" : "web";
  c.header("Set-Cookie", cookieString(c, OAUTH_COOKIE, "", 0), { append: true });
  const youtubeFor = saved?.youtubeFor;
  const fail = (code: string) =>
    youtubeFor ? youtubeRedirect(c, client, "youtubeError", code) : authErrorRedirect(c, code, client);

  if (!(youtubeFor ? isYoutubeConnectEnabled() : isGoogleAuthEnabled())) return fail("unavailable");
  const errorParam = c.req.query("error");
  if (errorParam) return fail("cancelled");

  const code = c.req.query("code") ?? "";
  const state = c.req.query("state") ?? "";
  const nowSec = Math.floor(Date.now() / 1000);
  if (!code || !state || !saved || saved.exp <= nowSec) return fail("expired");

  const stateA = Buffer.from(state, "utf8");
  const stateB = Buffer.from(saved.state, "utf8");
  if (stateA.length !== stateB.length || !timingSafeEqual(stateA, stateB)) {
    return fail("expired");
  }
  // Signed out, or in as someone else, since leaving for Google: don't mix up two people's subscriptions.
  if (youtubeFor && "uid" in youtubeFor && getSession(c)?.uid !== youtubeFor.uid) return fail("expired");

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: oauthCallbackUrl(c),
        grant_type: "authorization_code",
        code_verifier: saved.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!tokenRes.ok) {
      console.error(`[auth] Google token exchange failed: ${tokenRes.status}`);
      return fail("failed");
    }
    const tokenData = (await tokenRes.json()) as { access_token?: string; scope?: string };
    if (!tokenData.access_token) return fail("failed");

    if (youtubeFor) {
      // Google lets people continue with the YouTube box unticked.
      if (!tokenData.scope?.split(" ").includes(YOUTUBE_SCOPE)) return fail("cancelled");
      const channels = await fetchSubscriptions(tokenData.access_token);
      return youtubeRedirect(c, client, "youtube", holdSubscriptions(youtubeFor, channels));
    }

    const userRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!userRes.ok) return authErrorRedirect(c, "failed", client);
    const profile = (await userRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };
    if (!profile.email || !profile.email_verified || !isAllowedEmail(profile.email)) {
      return authErrorRedirect(c, "unauthorized", client);
    }

    const email = profile.email.toLowerCase();
    const role: UserRole = adminEmails().has(email) ? "owner" : "user";
    const fallbackId = profile.sub ? `google:${profile.sub}` : `email:${email}`;
    const stored = upsertUser({
      id: fallbackId,
      email,
      name: profile.name,
      avatarUrl: profile.picture,
      role,
    });
    const uid = stored?.id ?? fallbackId;

    if (client === "native") {
      const exchangeCode = createNativeAuthCode(
        {
          id: uid,
          email,
          name: stored?.name ?? profile.name ?? null,
          role: stored?.role ?? role,
        },
        saved.nativeChallenge ?? null,
      );
      if (!exchangeCode) return authErrorRedirect(c, "failed", "native");
      return c.redirect(`${NATIVE_CALLBACK_SCHEME}?code=${encodeURIComponent(exchangeCode)}`, 302);
    }

    setSessionCookie(c, email, {
      uid,
      name: stored?.name ?? profile.name,
      role: stored?.role ?? role,
      tv: stored?.tokenVersion ?? 1,
    });
    return c.redirect("/", 302);
  } catch (error) {
    const message = (error as Error).message;
    console.error(`[auth] Google callback error: ${message}`);
    if (message.includes("accessNotConfigured")) {
      console.error("[auth] Turn on \"YouTube Data API v3\" for this Google Cloud project. See docs/DEPLOY.md.");
      return fail("unavailable");
    }
    return fail("failed");
  }
}

export async function exchangeNativeAuthCode(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const body = await c.req.json().catch(() => null);
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  const claimed = consumeNativeAuthCode(code);
  if (!claimed) return c.json({ error: "Sign-in code expired or invalid." }, 401);
  if (claimed.codeChallenge) {
    const verifier = typeof body?.codeVerifier === "string" ? body.codeVerifier.trim() : "";
    const computed = verifier ? createHash("sha256").update(verifier).digest("base64url") : "";
    const a = Buffer.from(computed, "utf8");
    const b = Buffer.from(claimed.codeChallenge, "utf8");
    if (!verifier || a.length !== b.length || !timingSafeEqual(a, b)) {
      return c.json({ error: "PKCE code verifier mismatch." }, 401);
    }
  }
  if (claimed.email && isGoogleAuthEnabled() && !isAllowedEmail(claimed.email)) {
    return c.json({ error: "This account is no longer authorized." }, 403);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const tv = getUserById(claimed.userId)?.tokenVersion ?? 1;
  const token = createSessionToken(nowSec, claimed.email ?? undefined, {
    uid: claimed.userId,
    name: claimed.name ?? undefined,
    role: claimed.role,
    tv,
  });
  const mediaToken = createMediaToken({ uid: claimed.userId, email: claimed.email ?? undefined, tv }, nowSec);
  return c.json({
    ok: true,
    token,
    mediaToken,
    user: {
      id: claimed.userId,
      email: claimed.email ?? undefined,
      name: claimed.name ?? undefined,
      role: claimed.role,
    },
  });
}

// ---------- Proxy-safe client IP extraction & password login rate limit ----------

function trustProxyMode(): "true" | "cloudflare" | "false" {
  const mode = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (mode === "true") return "true";
  if (mode === "cloudflare") return "cloudflare";
  return "false";
}

export function extractClientIp(c: Context): string {
  // Only trust platform-specific edge headers when running on that verified platform
  // (prevents Fly-Client-IP / CF-Connecting-IP spoofing on Railway, VPS, or bare Node).
  if (process.env.FLY_APP_NAME?.trim()) {
    const flyIp = c.req.header("fly-client-ip")?.trim();
    if (flyIp) return flyIp;
  }
  if (trustProxyMode() === "cloudflare") {
    const cfIp = c.req.header("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
  }

  // Only trust generic X-Forwarded-For / X-Real-IP when TRUST_PROXY=true (and use the rightmost proxy-appended IP,
  // never the spoofable leftmost client-supplied header value).
  if (trustProxyMode() === "true") {
    const forwarded = c.req.header("x-forwarded-for");
    if (forwarded) {
      const hops = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1];
    }
    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }

  // Fallback to direct socket remoteAddress if exposed by @hono/node-server, else local.
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress || "local";
}

function clientIp(c: Context): string {
  return extractClientIp(c);
}

export function checkLoginRateLimit(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
  const bucket = attempts.get(key);
  if (!bucket || bucket.resetAt <= now) return { ok: true };
  if (bucket.count >= MAX_ATTEMPTS) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  return { ok: true };
}

export function recordFailedLogin(key: string, now = Date.now()): void {
  const bucket = attempts.get(key);
  if (!bucket || bucket.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    bucket.count += 1;
  }
  if (attempts.size > 2000) {
    for (const [k, v] of attempts) if (v.resetAt <= now) attempts.delete(k);
  }
}

export function resetLoginRateLimit(key: string): void {
  attempts.delete(key);
}

export function loginRateKey(c: Context): string {
  return clientIp(c);
}

// ---------- Middleware ----------

const PUBLIC_API_PATHS = new Set([
  "/api/health",
  "/api/auth/status",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/google",
  "/api/auth/google/callback",
  "/api/auth/native/exchange",
  "/api/auth/youtube", // checks who is asking itself: a native app's system browser has no session
]);

const NATIVE_ORIGINS = new Set([
  "capacitor://localhost",
  "ionic://localhost",
  "http://localhost",
  "https://localhost",
]);

const DEV_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

export function allowedOrigin(origin: string): string | null {
  if (!origin) return null;
  if (NATIVE_ORIGINS.has(origin)) return origin;
  if (process.env.NODE_ENV !== "production" && DEV_ORIGINS.has(origin)) return origin;
  const extra = (process.env.CORS_ORIGINS ?? "")
    .split(/[,\s]+/)
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (extra.includes(origin)) return origin;
  const publicUrl = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (publicUrl && origin === publicUrl) return origin;
  return null;
}

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://s.ytimg.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https://i.ytimg.com https://yt3.ggpht.com https://yt3.googleusercontent.com https://cdn.bsky.app data: blob:",
  "media-src 'self' blob:",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isSameRequestOrigin(c: Context, origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const cleanOrigin = parsed.origin;
  if (allowedOrigin(cleanOrigin)) return true;

  const host = (c.req.header("x-forwarded-host") || c.req.header("host") || "").split(",")[0].trim().toLowerCase();
  if (host && parsed.host.toLowerCase() === host && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
    return true;
  }
  try {
    if (new URL(c.req.url).origin === cleanOrigin) return true;
  } catch {}
  return false;
}

/** Defense-in-depth CSRF protection for cookie-authenticated mutating API calls. */
export const requireSameOrigin: MiddlewareHandler = async (c, next) => {
  if (!MUTATING_METHODS.has(c.req.method.toUpperCase())) return next();
  // Bearer-authenticated native requests aren't ambiently sent by browsers (immune to CSRF).
  if (bearerToken(c)) return next();

  const origin = c.req.header("origin")?.trim();
  if (origin) {
    if (!isSameRequestOrigin(c, origin)) {
      c.header("Cache-Control", "no-store");
      return c.json({ error: "Cross-origin request blocked." }, 403);
    }
    return next();
  }

  const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    c.header("Cache-Control", "no-store");
    return c.json({ error: "Cross-origin request blocked." }, 403);
  }
  return next();
};

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  if (isSecureRequest(c)) {
    c.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  if (!c.res.headers.get("Content-Security-Policy")) {
    c.header("Content-Security-Policy", APP_CSP);
  }
  // Never let a shared CDN cache authenticated private API responses.
  if (isAuthEnabled() && c.req.path.startsWith("/api/") && !PUBLIC_API_PATHS.has(c.req.path)) {
    const existing = c.res.headers.get("Cache-Control");
    if (!existing || existing.includes("public") || existing.includes("s-maxage")) {
      c.header("Cache-Control", "private, max-age=300");
    }
  }
};

export const requireAuth: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  if (!isAuthEnabled() || PUBLIC_API_PATHS.has(c.req.path)) return next();
  if (!isAuthenticated(c)) {
    c.header("Cache-Control", "no-store");
    return c.json({ error: "Authentication required" }, 401);
  }
  return next();
};
