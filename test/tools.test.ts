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
