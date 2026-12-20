import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Spotify, SpotifyError, entryTrack, parseQuery, pickMatch, playlistIdFrom, trackLite, type Resolved, type TrackLite } from "./spotify";

const out = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof SpotifyError ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}` }],
});
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const uriList = z.array(z.string().regex(/^spotify:(track|album|artist|show|episode|playlist):[A-Za-z0-9]+$/)).min(1).max(200);
const trackUris = z.array(z.string().regex(/^spotify:(track|episode):[A-Za-z0-9]+$/)).min(1).max(200);
const range = z.enum(["short_term", "medium_term", "long_term"]).default("medium_term").describe("short=~4 weeks, medium=~6 months, long=~1 year+");


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs a player command. Spotify answers 404 when no device is active; in that case we look for an
 * online-but-idle device, transfer playback to it (without starting anything), and retry once.
 */
export async function withDevice<T>(sp: Spotify, fn: () => Promise<T>): Promise<{ result: T; woke?: string }> {
  try {
    return { result: await fn() };
  } catch (e) {
    if (!(e instanceof SpotifyError) || e.status !== 404) throw e;
    const devices: any[] = ((await sp.get("/me/player/devices"))?.devices ?? []).filter((d: any) => !d.is_restricted && d.id);
    if (!devices.length) throw new Error("No Spotify device is online. Open Spotify on your phone, computer or speaker, then try again.");
    const target = devices.find((d) => d.is_active) ?? devices[0];
    await sp.call("PUT", "/me/player", { body: { device_ids: [target.id], play: false } });
    await sleep(800);
    try {
      return { result: await fn(), woke: target.name };
    } catch (e2) {
      if (e2 instanceof SpotifyError && e2.status === 404)
        throw new Error(`Found "${target.name}" but could not wake it. Open Spotify on that device and try again.`);
      throw e2;
    }
  }
}

export function buildServer(accessToken: string): McpServer {
  const sp = new Spotify(accessToken);
  const server = new McpServer({ name: "spotify-mcp-worker", version: "0.1.0" });

  function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S, fn: (a: z.infer<z.ZodObject<S>>) => Promise<unknown>, readOnly = true) {
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly } }, (async (a: any) => {
      const t0 = Date.now();
      try {
        const r = out(await fn(a));
        console.log(JSON.stringify({ tool: name, ...(a?.action ? { action: a.action } : {}), ok: true, ms: Date.now() - t0 }));
        return r;
      } catch (e) {
        console.log(JSON.stringify({ tool: name, ...(a?.action ? { action: a.action } : {}), ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) }));
        return fail(e);
      }
    }) as any);
  }

  const nowPlayingShape = (s: any) =>
    s
      ? {
          is_playing: s.is_playing,
          progress_ms: s.progress_ms,
          track: trackLite(s.item, true),
          device: s.device ? { id: s.device.id, name: s.device.name, type: s.device.type, volume: s.device.volume_percent } : undefined,
          shuffle: s.shuffle_state,
          repeat: s.repeat_state,
          context: s.context?.uri,
        }
      : { is_playing: false, note: "Nothing is playing and no active device." };

  // ---------- playback ----------
  tool("get_now_playing", "What is playing right now: track, progress, device, shuffle/repeat.", {}, async () =>
    nowPlayingShape(await sp.get("/me/player", { additional_types: "track,episode" })));

  tool("get_queue", "The current track plus the upcoming queue.", {}, async () => {
    const q = await sp.get("/me/player/queue");
    return { now_playing: trackLite(q?.currently_playing, true), up_next: (q?.queue ?? []).slice(0, 30).map(trackLite).filter(Boolean) };
  });

  tool("add_to_queue", "Add a track to the end of the playback queue (needs an active device).",
    { uri: z.string().regex(/^spotify:(track|episode):[A-Za-z0-9]+$/) },
    async ({ uri }) => {
      const { woke } = await withDevice(sp, () => sp.call("POST", "/me/player/queue", { query: { uri } }));
      return { queued: uri, ...(woke ? { woke_device: woke } : {}) };
    }, false);

  tool("playback_control", "Control playback: play (optionally a uri/context), pause, next, previous, or toggle shuffle.",
    {
      action: z.enum(["play", "pause", "next", "previous", "shuffle_on", "shuffle_off"]),
      context_uri: z.string().optional().describe("album/playlist/artist URI to play (play only)"),
      track_uris: z.array(z.string()).max(50).optional().describe("tracks to play instead of a context (play only)"),
      device_id: z.string().optional(),
    },
    async ({ action, context_uri, track_uris, device_id }) => {
      const q = { device_id };
      const run = () => {
        if (action === "play") return sp.call("PUT", "/me/player/play", { query: q, body: context_uri || track_uris ? { context_uri, uris: track_uris } : undefined });
        if (action === "pause") return sp.call("PUT", "/me/player/pause", { query: q });
        if (action === "next") return sp.call("POST", "/me/player/next", { query: q });
        if (action === "previous") return sp.call("POST", "/me/player/previous", { query: q });
        return sp.call("PUT", "/me/player/shuffle", { query: { state: action === "shuffle_on", device_id } });
      };
      const restricted = (e: unknown) => e instanceof SpotifyError && e.status === 403 && /isn't possible right now/.test(e.message);
      const hasContent = !!(context_uri || track_uris);

      // "play" is verified: Spotify can accept the command while a stale device ignores it, so we
      // check that playback actually started and otherwise try the other online devices.
      const playVerified = async (): Promise<Record<string, unknown>> => {
        const started = async () => { await sleep(1200); const st = await sp.get("/me/player").catch(() => null); return st?.is_playing ? st : null; };
        const content = hasContent ? { context_uri, uris: track_uris } : undefined;
        let note: string | undefined;
        let woke: string | undefined;
        try {
          const r = await withDevice(sp, run);
          woke = r.woke;
          if (await started()) return { ok: true, action, ...(woke ? { woke_device: woke } : {}) };
        } catch (e) {
          if (!restricted(e)) throw e;
        }
        // Nothing started. Without explicit content, fall back to the last played track.
        let body: unknown = content;
        if (!body) {
          const last = (await sp.get("/me/player/recently-played", { limit: 1 })).items?.[0]?.track;
          if (last?.uri) { body = { uris: [last.uri] }; note = `Nothing was loaded to resume, so started your last played track: ${last.name}.`; }
        }
        const state = await sp.get("/me/player").catch(() => null);
        const failedId = state?.device?.id;
        const devices: any[] = ((await sp.get("/me/player/devices"))?.devices ?? []).filter((d: any) => !d.is_restricted && d.id);
        // Current device first (with the fallback body), then every other online device.
        const order = [...devices.filter((d) => d.id === failedId), ...devices.filter((d) => d.id !== failedId)];
        for (const d of order) {
          try {
            await sp.call("PUT", "/me/player/play", { query: { device_id: d.id }, body });
            if (await started()) {
              const moved = d.id !== failedId && failedId ? ` ("${state?.device?.name}" did not respond, so it played on "${d.name}")` : "";
              return { ok: true, action, device: d.name, ...(note ? { note: note + moved } : moved ? { note: moved.trim() } : {}) };
            }
          } catch (e) {
            if (!(e instanceof SpotifyError) || ![403, 404].includes(e.status)) throw e;
          }
        }
        if (!devices.length) throw new Error("No Spotify device is online. Open Spotify on your phone, computer or speaker, then try again.");
        throw new Error("Spotify accepted the command but nothing started playing on any online device. Open Spotify on the device you want to use and try again.");
      };

      const attempt = async (): Promise<Record<string, unknown>> => {
        if (action === "play" && !device_id) return playVerified();
        try {
          // Pausing needs no device wake-up: if nothing is active, nothing is playing.
          if (action === "pause" || device_id) { await run(); return { ok: true, action }; }
          const { woke } = await withDevice(sp, run);
          return { ok: true, action, ...(woke ? { woke_device: woke } : {}) };
        } catch (e) {
          if (restricted(e) && action === "pause") return { ok: true, action, note: "Nothing was playing." };
          throw e;
        }
      };
      return await attempt();
    }, false);

  tool("list_devices", "Spotify Connect devices that can play right now.", {}, async () =>
    ((await sp.get("/me/player/devices"))?.devices ?? []).map((d: any) => ({ id: d.id, name: d.name, type: d.type, active: d.is_active, volume: d.volume_percent })));

  // ---------- taste ----------
  tool("get_top_items", "Your top tracks or artists over a time range.",
    { type: z.enum(["tracks", "artists"]), time_range: range, limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().min(0).default(0) },
    async ({ type, time_range, limit, offset }) => {
      const r = await sp.get(`/me/top/${type}`, { time_range, limit, offset });
      return type === "tracks"
        ? r.items.map(trackLite)
        : r.items.map((a: any) => ({ uri: a.uri, name: a.name, genres: a.genres ?? [] }));
    });

  tool("get_recently_played", "Your most recently played tracks (up to 50).",
    { limit: z.number().int().min(1).max(50).default(30) },
    async ({ limit }) => (await sp.get("/me/player/recently-played", { limit })).items.map((i: any) => ({ played_at: i.played_at, ...trackLite(i.track) })));

  tool("get_taste_profile", "One-call summary of your taste: top artists and tracks (long and short term), recent plays, liked-song count. Compact 'Artist - Title' strings.", {}, async () => {
    const line = (t: any) => { const x = trackLite(t); return x ? `${x.artists} - ${x.name}` : null; };
    const aLong = await sp.get("/me/top/artists", { time_range: "long_term", limit: 40 });
    const aShort = await sp.get("/me/top/artists", { time_range: "short_term", limit: 25 });
    const tLong = await sp.get("/me/top/tracks", { time_range: "long_term", limit: 30 });
    const tShort = await sp.get("/me/top/tracks", { time_range: "short_term", limit: 25 });
    const recent = await sp.get("/me/player/recently-played", { limit: 25 });
    const liked = await sp.get("/me/tracks", { limit: 1 });
    const genres = new Map<string, number>();
    for (const a of aLong.items) for (const g of a.genres ?? []) genres.set(g, (genres.get(g) ?? 0) + 1);
    return {
      liked_songs_total: liked.total,
      ...(genres.size ? { top_genres: [...genres].sort((x, y) => y[1] - x[1]).slice(0, 15).map(([g, n]) => `${g} (${n})`) } : {}),
      top_artists_long_term: aLong.items.map((a: any) => a.name),
      top_artists_short_term: aShort.items.map((a: any) => a.name),
      top_tracks_long_term: tLong.items.map(line).filter(Boolean),
      top_tracks_short_term: tShort.items.map(line).filter(Boolean),
      recently_played: recent.items.map((i: any) => line(i.track)).filter(Boolean),
    };
  });

  // ---------- library ----------
  tool("list_liked_songs", "Your Liked Songs, newest first, paged.",
    { limit: z.number().int().min(1).max(50).default(50), offset: z.number().int().min(0).default(0), added_after: z.string().optional().describe("ISO date; only songs liked after this") },
    async ({ limit, offset, added_after }) => {
      const r = await sp.get("/me/tracks", { limit, offset });
      const cut = added_after ? Date.parse(added_after) : 0;
      const items = r.items.filter((i: any) => Date.parse(i.added_at) >= cut).map((i: any) => ({ added_at: i.added_at, ...trackLite(i.track) }));
      // `total` counts every liked song; `matched` is how many on this page pass added_after.
      return { total: r.total, offset, ...(added_after ? { matched: items.length } : {}), items };
    });

  tool("save_to_library", "Like/save tracks, albums etc. to your library by URI.", { uris: uriList }, async ({ uris }) => {
    for (const c of chunk(uris, 40)) await sp.call("PUT", "/me/library", { query: { uris: c.join(",") } });
    return { saved: uris.length };
  }, false);

  tool("remove_from_library", "Remove tracks, albums etc. from your library by URI.", { uris: uriList }, async ({ uris }) => {
    for (const c of chunk(uris, 40)) await sp.call("DELETE", "/me/library", { query: { uris: c.join(",") } });
    return { removed: uris.length };
  }, false);

  tool("check_saved", "Check which URIs are already in your library.", { uris: uriList }, async ({ uris }) => {
    const res: Record<string, boolean> = {};
    for (const c of chunk(uris, 40)) {
      const flags: boolean[] = await sp.get("/me/library/contains", { uris: c.join(",") });
      c.forEach((u, i) => (res[u] = flags[i]));
    }
    return res;
  });

  // ---------- search / resolve ----------
  tool("search", "Search Spotify (max 10 results per call in dev mode).",
    { query: z.string().min(1), type: z.enum(["track", "artist", "album", "playlist"]).default("track"), limit: z.number().int().min(1).max(10).default(5) },
    async ({ query, type, limit }) => {
      const r = await sp.get("/search", { q: query, type, limit });
      const list = r[type + "s"]?.items ?? [];
      return type === "track" ? list.map(trackLite) : list.filter(Boolean).map((x: any) => ({ uri: x.uri, name: x.name, artists: x.artists?.map((a: any) => a.name).join(", ") }));
    });

  tool("resolve_tracks", "Turn 'Artist - Title' strings into Spotify track URIs WITHOUT adding anything. Skips lofi/remix/slowed/cover versions unless the query asks for them. Review the result (esp. confidence=low) before calling add_playlist_items. Max 25 per call.",
    { queries: z.array(z.string().min(2)).min(1).max(25) },
    async ({ queries }) => {
      const results: Resolved[] = await Promise.all(queries.map(async (q) => {
        const { artist, title } = parseQuery(q);
        const r = await sp.get("/search", { q: artist ? `track:${title} artist:${artist}` : title, type: "track", limit: 10 });
        return pickMatch(q, r.tracks?.items ?? []);
      }));
      return { results, uris_high_confidence: results.filter((r) => r.confidence === "high").map((r) => r.match!.uri) };
    });

  // ---------- playlists ----------
  tool("list_playlists", "Your playlists (owned and followed).", { limit: z.number().int().min(1).max(50).default(50), offset: z.number().int().min(0).default(0) },
    async ({ limit, offset }) => {
      const r = await sp.get("/me/playlists", { limit, offset });
      return { total: r.total, items: r.items.map((p: any) => ({ id: p.id, name: p.name, public: p.public, collaborative: p.collaborative, owner: p.owner?.display_name ?? p.owner?.id, count: (p.items ?? p.tracks)?.total })) };
    });

  tool("get_playlist", "Playlist details and tracks (paged, 50 per page). Accepts an id, URI or URL.",
    { playlist: z.string(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(50) },
    async ({ playlist, offset, limit }) => {
      const id = playlistIdFrom(playlist);
      const [meta, items] = await Promise.all([sp.get(`/playlists/${id}`, { fields: "id,name,description,public,owner(id,display_name)" }), sp.get(`/playlists/${id}/items`, { offset, limit })]);
      // Spotify returns the string "null" for an empty description.
      if (meta.description === "null" || meta.description == null) meta.description = "";
      return { ...meta, total: items.total, offset, tracks: items.items.map(entryTrack).filter(Boolean) };
    });

  tool("create_playlist", "Create a playlist (private by default).", { name: z.string().min(1), description: z.string().optional(), public: z.boolean().default(false) },
    async (a) => {
      const p = await sp.call("POST", "/me/playlists", { body: { name: a.name, description: a.description, public: a.public } });
      let isPublic: boolean | undefined = p.public;
      let warning: string | undefined;
      if (a.public === false) {
        // The create response can claim private while the playlist is public, so read it back and fix it.
        try {
          const read = async () => (await sp.get(`/playlists/${p.id}`, { fields: "public" })).public;
          isPublic = await read();
          if (isPublic !== false) {
            await sp.call("PUT", `/playlists/${p.id}`, { body: { public: false } });
            isPublic = await read();
          }
          if (isPublic !== false) warning = "Spotify still reports this playlist as PUBLIC even though private was requested (a known quirk of its 2026 API). Make it private in the Spotify app.";
        } catch {
          warning = "The playlist was created, but its privacy could not be verified. Check it in the Spotify app.";
        }
      }
      return { id: p.id, uri: p.uri, url: p.external_urls?.spotify, public: isPublic, ...(warning ? { warning } : {}) };
    }, false);

  tool("update_playlist", "Rename a playlist or change its description / privacy.", { playlist: z.string(), name: z.string().optional(), description: z.string().optional(), public: z.boolean().optional() },
    async ({ playlist, ...body }) => { await sp.call("PUT", `/playlists/${playlistIdFrom(playlist)}`, { body }); return { ok: true }; }, false);

  tool("add_playlist_items", "Append tracks to a playlist by URI (use resolve_tracks first if you only have names).",
    { playlist: z.string(), uris: trackUris, position: z.number().int().min(0).optional() },
    async ({ playlist, uris, position }) => {
      const id = playlistIdFrom(playlist);
      let pos = position;
      for (const c of chunk(uris, 100)) { await sp.call("POST", `/playlists/${id}/items`, { body: { uris: c, position: pos } }); if (pos !== undefined) pos += c.length; }
      return { added: uris.length };
    }, false);

  tool("remove_playlist_items", "Remove all occurrences of tracks from a playlist.", { playlist: z.string(), uris: trackUris },
    async ({ playlist, uris }) => {
      const id = playlistIdFrom(playlist);
      for (const c of chunk(uris, 100)) {
        try { await sp.call("DELETE", `/playlists/${id}/items`, { body: { items: c.map((uri) => ({ uri })) } }); }
        catch (e) { if (e instanceof SpotifyError && e.status === 400) await sp.call("DELETE", `/playlists/${id}/items`, { body: { tracks: c.map((uri) => ({ uri })) } }); else throw e; }
      }
      return { removed: uris.length };
    }, false);

  tool("reorder_playlist_items", "Move a block of tracks within a playlist.",
    { playlist: z.string(), range_start: z.number().int().min(0), insert_before: z.number().int().min(0), range_length: z.number().int().min(1).default(1) },
    async ({ playlist, ...body }) => { await sp.call("PUT", `/playlists/${playlistIdFrom(playlist)}/items`, { body }); return { ok: true }; }, false);

  tool("replace_playlist_items", "Replace ALL tracks in a playlist with this list (destructive).", { playlist: z.string(), uris: z.array(z.string()).max(100) },
    async ({ playlist, uris }) => { await sp.call("PUT", `/playlists/${playlistIdFrom(playlist)}/items`, { body: { uris } }); return { ok: true, count: uris.length }; }, false);

  tool("find_duplicates", "Find duplicate tracks inside one playlist, or shared across several (scans up to 400 tracks each; max 5 playlists).",
    { playlists: z.array(z.string()).min(1).max(5) },
    async ({ playlists }) => {
      const seen = new Map<string, { track: TrackLite; in: Set<string> }>();
      const within: Record<string, string[]> = {};
      for (const p of playlists) {
        const id = playlistIdFrom(p);
        const counts = new Map<string, number>();
        for (let offset = 0; offset < 400; offset += 50) {
          const page = await sp.get(`/playlists/${id}/items`, { offset, limit: 50 });
          for (const e of page.items) {
            const t = entryTrack(e); if (!t) continue;
            counts.set(t.uri, (counts.get(t.uri) ?? 0) + 1);
            const s = seen.get(t.uri) ?? { track: t, in: new Set<string>() }; s.in.add(id); seen.set(t.uri, s);
          }
          if (offset + 50 >= page.total) break;
        }
        within[id] = [...counts].filter(([, n]) => n > 1).map(([u]) => `${seen.get(u)!.track.artists} - ${seen.get(u)!.track.name}`);
      }
      return {
        duplicates_within_playlist: within,
        shared_across_playlists: [...seen.values()].filter((s) => s.in.size > 1).map((s) => ({ track: `${s.track.artists} - ${s.track.name}`, uri: s.track.uri, playlists: [...s.in] })),
      };
    });

  return server;
}
