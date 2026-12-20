const API = "https://api.spotify.com/v1";
const ACCOUNTS = "https://accounts.spotify.com";

export const SPOTIFY_SCOPES = [
  "user-top-read",
  "user-read-recently-played",
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
];

export class SpotifyError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

const basic = (id: string, secret: string) => "Basic " + btoa(`${id}:${secret}`);

export function authorizeUrl(o: { clientId: string; redirectUri: string; state: string; challenge: string }) {
  const u = new URL(ACCOUNTS + "/authorize");
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    scope: SPOTIFY_SCOPES.join(" "),
    state: o.state,
    code_challenge_method: "S256",
    code_challenge: o.challenge,
    show_dialog: "false",
  }).toString();
  return u.toString();
}

async function tokenRequest(body: URLSearchParams, id: string, secret: string): Promise<TokenResponse> {
  const res = await fetch(ACCOUNTS + "/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic(id, secret) },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new SpotifyError(res.status, json.error ?? "token_error");
  return json as TokenResponse;
}

export const exchangeCode = (code: string, verifier: string, redirectUri: string, id: string, secret: string) =>
  tokenRequest(
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier }),
    id,
    secret,
  );

export const refreshAccessToken = (refreshToken: string, id: string, secret: string) =>
  tokenRequest(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }), id, secret);

/** Thin Spotify Web API client bound to one access token. */
export class Spotify {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private token: string) {}

  /** At most 3 requests in flight per MCP call: Spotify's edge sometimes answers bursts with 503. */
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= 3) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); } finally { this.active--; this.waiters.shift()?.(); }
  }

  /** Retries transient 429/502/503/504 a few times with a short backoff. */
  async call<T = any>(method: string, path: string, opts: { query?: Record<string, any>; body?: unknown } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.slot(() => this.callOnce<T>(method, path, opts));
      } catch (e) {
        const transient = e instanceof SpotifyError && [429, 502, 503, 504].includes(e.status);
        if (!transient || attempt >= 3) throw e;
        const wait = e instanceof SpotifyError && e.retryAfter ? Math.min(e.retryAfter, 3) * 1000 : 400 * (attempt + 1);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  private async callOnce<T = any>(method: string, path: string, opts: { query?: Record<string, any>; body?: unknown } = {}): Promise<T> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (res.status === 204 || res.status === 202) return undefined as T;
    const text = await res.text();
    const json = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const msg = json?.error?.message ?? json?.error ?? text.slice(0, 200) ?? "error";
      const ra = Number(res.headers.get("Retry-After") ?? "") || undefined;
      throw new SpotifyError(res.status, explain(res.status, String(msg), ra), ra);
    }
    return json as T;
  }

  get = <T = any>(path: string, query?: Record<string, any>) => this.call<T>("GET", path, { query });
}

function safeJson(t: string): any {
  try { return JSON.parse(t); } catch { return undefined; }
}

function explain(status: number, msg: string, retry?: number) {
  if (status === 429) return `Spotify rate limit hit; retry in ${retry ?? "a few"}s.`;
  if (status === 401) return "Spotify token expired or revoked; reconnect the connector.";
  if (status === 403 && /restriction/i.test(msg)) return "Spotify says that command isn't possible right now (nothing loaded to resume, or the player is already in that state).";
  if (status === 403) return `Spotify refused this call (${msg}). Dev-mode apps cannot use some endpoints.`;
  if (status === 404 && /device/i.test(msg)) return "No active Spotify device. Open Spotify somewhere and start playback first.";
  return `Spotify ${status}: ${msg}`;
}

// ---------- shaping helpers ----------

export interface TrackLite {
  uri: string;
  name: string;
  artists: string;
  album: string;
  duration_ms: number;
  /** Album cover URL (~300px). Only set when requested. */
  art?: string;
}

export function trackLite(t: any, withArt = false): TrackLite | null {
  if (!t || !t.uri) return null;
  const imgs: any[] = t.album?.images ?? [];
  const art = withArt === true ? (imgs[1] ?? imgs[0])?.url : undefined;
  return {
    uri: t.uri,
    name: t.name,
    artists: (t.artists ?? []).map((a: any) => a.name).join(", "),
    album: t.album?.name ?? "",
    duration_ms: t.duration_ms ?? 0,
    ...(art ? { art } : {}),
  };
}

/** Spotify renamed playlist entry `track` to `item` in 2026; accept both. */
export const entryTrack = (e: any) => trackLite(e?.item ?? e?.track);

const BAD = /\b(lo-?fi|remix|slowed|reverb|sped up|nightcore|karaoke|8d|jhankar|2\.0|cover|tribute|instrumental version)\b/i;

export const norm = (s: string) =>
  s.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function parseQuery(q: string): { artist?: string; title: string } {
  const i = q.indexOf(" - ");
  if (i > 0) return { artist: q.slice(0, i).trim(), title: q.slice(i + 3).trim() };
  return { title: q.trim() };
}

export interface Resolved {
  query: string;
  match: TrackLite | null;
  confidence: "high" | "low" | "none";
  alternatives: TrackLite[];
}

export function pickMatch(query: string, items: any[], allowVersions = false): Resolved {
  const { artist, title } = parseQuery(query);
  const cands = items
    .map((t) => ({ raw: t, lite: trackLite(t) }))
    .filter((c): c is { raw: any; lite: TrackLite } => !!c.lite);
  const clean = cands.filter((c) => allowVersions || !BAD.test(`${c.lite.name} ${c.lite.album}`) || BAD.test(query));
  const pool = clean.length ? clean : [];
  const nt = norm(title);
  const na = artist ? norm(artist) : "";
  const scored = pool.map((c) => {
    const titleOk = norm(c.lite.name) === nt;
    const artistOk = !na || norm(c.lite.artists).includes(na) || na.split(" ").every((w) => norm(c.lite.artists).includes(w));
    return { c, titleOk, artistOk };
  });
  const exact = scored.filter((s) => s.titleOk && s.artistOk);
  const best = exact.find((s) => s.c.raw.album?.album_type !== "compilation") ?? exact[0];
  if (best) return { query, match: best.c.lite, confidence: "high", alternatives: pool.filter((p) => p !== best.c).slice(0, 3).map((p) => p.lite) };
  const loose = scored.find((s) => s.artistOk) ?? scored[0];
  if (loose) return { query, match: loose.c.lite, confidence: "low", alternatives: pool.filter((p) => p !== loose.c).slice(0, 3).map((p) => p.lite) };
  return { query, match: null, confidence: "none", alternatives: cands.slice(0, 3).map((c) => c.lite) };
}

export function playlistIdFrom(input: string): string {
  const m = input.match(/playlist[/:]([A-Za-z0-9]+)/);
  return m ? m[1] : input.trim();
}
