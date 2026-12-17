import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_URL: string;
  SPOTIFY_CLIENT_ID: string;
  SPOTIFY_CLIENT_SECRET: string;
  ALLOWED_SPOTIFY_USER_ID: string;
}

/** Stored (encrypted) with each MCP grant; handed to tool handlers as ctx.props. */
export interface Props extends Record<string, unknown> {
  spotifyUserId: string;
  accessToken: string;
  refreshToken: string;
  /** epoch ms when accessToken expires */
  expiresAt: number;
}
