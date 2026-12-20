import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { buildServer } from "../src/tools";

afterEach(() => vi.unstubAllGlobals());

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer("tok").connect(b);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(a);
  return c;
}

it("exposes the tool list", async () => {
  const names = (await (await connect()).listTools()).tools.map((t) => t.name);
  for (const n of ["get_now_playing", "get_queue", "resolve_tracks", "add_playlist_items", "get_taste_profile"]) expect(names).toContain(n);
});

it("get_queue shapes Spotify's response", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
    currently_playing: { uri: "spotify:track:a", name: "A", artists: [{ name: "X" }], album: { name: "Al" }, duration_ms: 1 },
    queue: [{ uri: "spotify:track:b", name: "B", artists: [{ name: "Y" }], album: { name: "Bl" }, duration_ms: 2 }],
  })));
  const r: any = await (await connect()).callTool({ name: "get_queue", arguments: {} });
  const j = JSON.parse(r.content[0].text);
  expect(j.now_playing.name).toBe("A");
  expect(j.up_next[0].artists).toBe("Y");
});

it("reports Spotify errors as tool errors", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "x" } }), { status: 429, headers: { "Retry-After": "0" } }));
  const r: any = await (await connect()).callTool({ name: "get_queue", arguments: {} });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("rate limit");
});

it("retries a transient 503 and then succeeds", async () => {
  let n = 0;
  vi.stubGlobal("fetch", async () => (++n < 3 ? new Response("Turnstile Unavailable", { status: 503 }) : new Response(JSON.stringify({ currently_playing: null, queue: [] }))));
  const r: any = await (await connect()).callTool({ name: "get_queue", arguments: {} });
  expect(r.isError).toBeFalsy();
  expect(n).toBe(3);
});

const playlistStub = (state: { public: boolean }, log: string[]) => async (url: any, init: any = {}) => {
  const method = init.method ?? "GET";
  log.push(method);
  if (method === "POST") return new Response(JSON.stringify({ id: "p1", uri: "spotify:playlist:p1", public: false }));
  if (method === "PUT") { state.public = JSON.parse(init.body).public; return new Response(null, { status: 200 }); }
  if (String(url).includes("/items")) return new Response(JSON.stringify({ total: 0, items: [] }));
  return new Response(JSON.stringify({ id: "p1", name: "n", description: "null", public: state.public }));
};
const call = async (name: string, args: Record<string, unknown>) =>
  JSON.parse(((await (await connect()).callTool({ name, arguments: args })) as any).content[0].text);

it("create_playlist re-checks privacy and makes a public one private", async () => {
  const log: string[] = [];
  vi.stubGlobal("fetch", playlistStub({ public: true }, log));
  const j = await call("create_playlist", { name: "n" });
  expect(log).toContain("PUT");
  expect(j.public).toBe(false);
  expect(j.warning).toBeUndefined();
});

it("get_playlist turns Spotify's \"null\" description into an empty string", async () => {
  vi.stubGlobal("fetch", playlistStub({ public: false }, []));
  expect((await call("get_playlist", { playlist: "p1" })).description).toBe("");
});

it("list_liked_songs says how many matched added_after", async () => {
  const item = (d: string) => ({ added_at: d, track: { uri: "spotify:track:a", name: "A", artists: [], album: {} } });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ total: 2, items: [item("2026-05-01T00:00:00Z"), item("2025-01-01T00:00:00Z")] })));
  expect((await call("list_liked_songs", { added_after: "2026-01-01" })).matched).toBe(1);
});

it("wakes an idle device and retries when nothing is active", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname === "/v1/me/player/devices") return new Response(JSON.stringify({ devices: [{ id: "d1", name: "Phone", is_active: false, is_restricted: false }] }));
    if (u.pathname === "/v1/me/player" && init?.method === "PUT") return new Response(null, { status: 204 });
    if (u.pathname === "/v1/me/player") return new Response(JSON.stringify({ is_playing: true, device: { id: "d1", name: "Phone" } }));
    if (u.pathname === "/v1/me/player/play") {
      return calls.filter((c) => c.endsWith("/play")).length === 1
        ? new Response(JSON.stringify({ error: { message: "Player command failed: No active device found" } }), { status: 404 })
        : new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 500 });
  });
  const r: any = await (await connect()).callTool({ name: "playback_control", arguments: { action: "play" } });
  expect(r.isError).toBeFalsy();
  expect(JSON.parse(r.content[0].text).woke_device).toBe("Phone");
  expect(calls).toContain("PUT /v1/me/player");
});

it("says to open Spotify when no device is online", async () => {
  vi.stubGlobal("fetch", async (url: any) =>
    String(url).includes("/devices") ? new Response(JSON.stringify({ devices: [] })) : new Response(JSON.stringify({ error: { message: "No active device" } }), { status: 404 }));
  const r: any = await (await connect()).callTool({ name: "playback_control", arguments: { action: "play" } });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("Open Spotify");
});

it("starts the last played track when there is nothing to resume", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname === "/v1/me/player/play") {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      return body?.uris ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ error: { message: "Player command failed: Restriction violated" } }), { status: 403 });
    }
    if (u.pathname === "/v1/me/player/recently-played") return new Response(JSON.stringify({ items: [{ track: { uri: "spotify:track:abc", name: "Song" } }] }));
    if (u.pathname === "/v1/me/player/devices") return new Response(JSON.stringify({ devices: [{ id: "d1", name: "Phone", is_active: true }] }));
    if (u.pathname === "/v1/me/player") return new Response(JSON.stringify({ is_playing: calls.filter((c) => c === "PUT /v1/me/player/play").length >= 2, device: { id: "d1", name: "Phone" } }));
    return new Response("{}", { status: 500 });
  });
  const r: any = await (await connect()).callTool({ name: "playback_control", arguments: { action: "play" } });
  expect(r.isError).toBeFalsy();
  expect(JSON.parse(r.content[0].text).note).toContain("Song");
});

it("treats pause with nothing playing as success", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Player command failed: Restriction violated" } }), { status: 403 }));
  const r: any = await (await connect()).callTool({ name: "playback_control", arguments: { action: "pause" } });
  expect(r.isError).toBeFalsy();
});

it("falls back to another device when the active one ignores play", async () => {
  let playedOn = "";
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/me/player/play") { playedOn = u.searchParams.get("device_id") ?? ""; return new Response(null, { status: 204 }); }
    if (u.pathname === "/v1/me/player/recently-played") return new Response(JSON.stringify({ items: [{ track: { uri: "spotify:track:abc", name: "Song" } }] }));
    if (u.pathname === "/v1/me/player/devices") return new Response(JSON.stringify({ devices: [{ id: "stale", name: "Old PC", is_active: true }, { id: "good", name: "Speaker" }] }));
    if (u.pathname === "/v1/me/player") return new Response(JSON.stringify({ is_playing: playedOn === "good", device: { id: playedOn === "good" ? "good" : "stale", name: "x" } }));
    return new Response("{}", { status: 500 });
  });
  const r: any = await (await connect()).callTool({ name: "playback_control", arguments: { action: "play", track_uris: ["spotify:track:abc"] } });
  expect(r.isError).toBeFalsy();
  expect(JSON.parse(r.content[0].text).device).toBe("Speaker");
});
