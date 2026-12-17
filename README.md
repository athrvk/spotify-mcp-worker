# spotify-mcp-worker

A personal, single-user [MCP](https://modelcontextprotocol.io) server for Spotify, running on Cloudflare Workers (free plan). It fills the gaps in Claude's built-in Spotify connector: your top items, listening history, full playlists, now playing and queue, safe bulk playlist building, and library management.

You deploy your own copy. There is no shared hosted instance, and nothing about your deployment lives in this repo.

## How it works

```
Claude (custom connector) --MCP over HTTPS + OAuth--> your Worker --Bearer--> Spotify Web API
```

- The Worker is its own OAuth server toward Claude ([`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)) and uses Spotify as the upstream login (Authorization Code + PKCE).
- Only the Spotify account in `ALLOWED_SPOTIFY_USER_ID` can sign in.
- Spotify tokens are stored encrypted inside the OAuth grant in KV. Claude never sees them.
- MCP is served statelessly (no Durable Objects needed).

## Tools

| Area | Tools |
|---|---|
| Playback | `get_now_playing`, `get_queue`, `add_to_queue`, `playback_control`, `list_devices` |
| Taste | `get_top_items`, `get_recently_played`, `get_taste_profile` |
| Library | `list_liked_songs`, `save_to_library`, `remove_from_library`, `check_saved` |
| Search | `search`, `resolve_tracks` (names -> URIs with confidence, adds nothing) |
| Playlists | `list_playlists`, `get_playlist`, `create_playlist`, `update_playlist`, `add_playlist_items`, `remove_playlist_items`, `reorder_playlist_items`, `replace_playlist_items`, `find_duplicates` |

## Spotify API limits (2026)

New Spotify apps run in development mode: the owner needs Premium, up to 5 allowlisted users, search returns at most 10 results, and several endpoints were removed (browse, artist top tracks, batch "get several", other users' playlists). Playback endpoints need an active Spotify device. **Refresh tokens expire 6 months after you first authorize**, so reconnect the connector about twice a year. Cloudflare's free plan allows 50 subrequests per request, which is why batch tools are capped.

## Known issues

- **Playlists created through the API can come out public** even when `public: false` is sent, and changing it afterwards via the API has no effect (description and name changes do work). This is a Spotify-side behavior seen with dev-mode apps in 2026. `create_playlist` returns a warning when it happens; set the playlist to private in the Spotify app.
- Dev-mode apps get empty `genres` on artists, so there is no genre breakdown.

## Setup

1. **Spotify app.** In the [Spotify developer dashboard](https://developer.spotify.com/dashboard) create an app. Redirect URI: `https://<your-worker-url>/callback` (you can add it after you know the URL). Note the client ID and secret.
2. **Install.** `npm install`
3. **Config.** `cp wrangler.example.toml wrangler.toml` (gitignored). Set `name`, then create KV: `npx wrangler kv namespace create OAUTH_KV` and paste the id.
4. **First deploy**, to learn the URL: `npx wrangler deploy`. It prints `https://<name>.<subdomain>.workers.dev`. Put that in `PUBLIC_URL` in `wrangler.toml`, and add `<url>/callback` to the Spotify app's redirect URIs.
5. **Secrets:**
   ```
   npx wrangler secret put SPOTIFY_CLIENT_ID
   npx wrangler secret put SPOTIFY_CLIENT_SECRET
   npx wrangler secret put ALLOWED_SPOTIFY_USER_ID   # your Spotify user id
   ```
6. `npx wrangler deploy` again.
7. **Connect.** In Claude: Settings -> Connectors -> Add custom connector -> `https://<your-worker-url>/mcp`. Approve the consent page, then sign in to Spotify.

For local dev, put the three secrets in `.dev.vars` (gitignored) and run `npm run dev`.

## Privacy

`wrangler.toml`, `.dev.vars` and all secrets are gitignored. Do not commit your Worker URL, KV id or Spotify credentials.

## Development

`npm test`, `npm run typecheck`. MIT licensed.
