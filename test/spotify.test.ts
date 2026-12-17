import { describe, expect, it } from "vitest";
import { norm, parseQuery, pickMatch, playlistIdFrom } from "../src/spotify";

const t = (name: string, artist: string, album = "Album") => ({
  uri: `spotify:track:${name.replace(/\W/g, "")}`, name, artists: [{ name: artist }], album: { name: album }, duration_ms: 1,
});

describe("resolve helpers", () => {
  it("parses Artist - Title", () => {
    expect(parseQuery("Pink Floyd - Time")).toEqual({ artist: "Pink Floyd", title: "Time" });
    expect(parseQuery("Time")).toEqual({ title: "Time" });
  });
  it("normalizes punctuation and brackets", () => {
    expect(norm("Time (2011 Remaster)")).toBe("time");
  });
  it("prefers the real track over lofi/remix versions", () => {
    const r = pickMatch("Pink Floyd - Time", [t("Time - Lofi", "Pink Floyd"), t("Time (Remix)", "DJ X"), t("Time", "Pink Floyd")]);
    expect(r.confidence).toBe("high");
    expect(r.match?.name).toBe("Time");
  });
  it("flags a loose match as low confidence", () => {
    const r = pickMatch("Pink Floyd - Time", [t("Money", "Pink Floyd")]);
    expect(r.confidence).toBe("low");
  });
  it("accepts ids, uris and urls", () => {
    expect(playlistIdFrom("spotify:playlist:abc123")).toBe("abc123");
    expect(playlistIdFrom("https://open.spotify.com/playlist/abc123?si=x")).toBe("abc123");
    expect(playlistIdFrom("abc123")).toBe("abc123");
  });
});

describe("compilations", () => {
  it("prefers the original album over a compilation copy", () => {
    const comp = { ...t("Yellow", "Coldplay", "Hits"), album: { name: "Hits", album_type: "compilation" } };
    const r = pickMatch("Coldplay - Yellow", [comp, t("Yellow", "Coldplay", "Parachutes")]);
    expect(r.match?.album).toBe("Parachutes");
  });
});
