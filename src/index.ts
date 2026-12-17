import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { defaultHandler } from "./auth";
import type { Env, Props } from "./env";
import { refreshAccessToken } from "./spotify";
import { buildServer } from "./tools";

const apiHandler = {
  async fetch(req: Request, _env: Env, ctx: ExecutionContext & { props?: Props }): Promise<Response> {
    const props = ctx.props as Props;
    const server = buildServer(props.accessToken);
    // Stateless: a fresh server + transport per request, plain JSON responses.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(req);
  },
};

let provider: OAuthProvider<Env> | undefined;
function getProvider(env: Env) {
  provider ??= new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: apiHandler as any,
    defaultHandler: defaultHandler as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["mcp"],
    requiredScopes: ["mcp"],
    resourceMetadata: { resource: `${env.PUBLIC_URL}/mcp`, authorization_servers: [env.PUBLIC_URL] },
    clientIdMetadataDocumentEnabled: true,
    tokenExchangeCallback: async (o: any) => {
      const props = o.props as Props;
      if (o.grantType === "authorization_code") {
        const ttl = Math.max(60, Math.floor((props.expiresAt - Date.now()) / 1000) - 60);
        return { accessTokenProps: props, newProps: props, accessTokenTTL: ttl };
      }
      if (o.grantType === "refresh_token") {
        try {
          const t = await refreshAccessToken(props.refreshToken, o.env.SPOTIFY_CLIENT_ID, o.env.SPOTIFY_CLIENT_SECRET);
          const next: Props = {
            ...props,
            accessToken: t.access_token,
            refreshToken: t.refresh_token ?? props.refreshToken,
            expiresAt: Date.now() + t.expires_in * 1000,
          };
          return { accessTokenProps: next, newProps: next, accessTokenTTL: Math.max(60, t.expires_in - 60) };
        } catch (e: any) {
          if (e?.status === 400 || e?.status === 401) {
            throw new OAuthError("invalid_grant", { description: "Spotify access expired or was revoked; reconnect." });
          }
          throw new OAuthError("temporarily_unavailable", { description: "Spotify unavailable", statusCode: 503 });
        }
      }
    },
  } as any);
  return provider;
}

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => getProvider(env).fetch(req, env, ctx),
};
