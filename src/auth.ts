import { OAuthError, authorizationErrorRedirect, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { Env, Props } from "./env";
import { Spotify, authorizeUrl, exchangeCode } from "./spotify";

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function s256(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function html(body: string, status = 200, headers?: Headers) {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem">${body}`, { status, headers: h });
}

function consentPage(d: ConsentDescription, handle: string) {
  const name = esc(d.clientName);
  return `<h1>Allow ${name} to use your Spotify?</h1>
<p>${d.clientDomain ? `Published by <strong>${esc(d.clientDomain)}</strong>.` : "This app registered itself; its name is not verified."}
Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong></p>" : ""}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form>`;
}

export const defaultHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const oauth = env.OAUTH_PROVIDER;
    const redirectUri = `${env.PUBLIC_URL}/callback`;

    try {
      if (url.pathname === "/") return html("<h1>Spotify MCP</h1><p>This is a private MCP server.</p>");

      if (url.pathname === "/authorize" && req.method === "GET") {
        const request = await oauth.parseAuthRequest(req);
        const details = await oauth.describeConsent(request);
        const consent = await oauth.beginConsent(request);
        return html(consentPage(details, consent.handle), 200, consent.headers);
      }

      if (url.pathname === "/authorize" && req.method === "POST") {
        const form = await req.formData();
        const handle = String(form.get("handle"));
        if (form.get("decision") !== "approve") {
          const denied = await oauth.denyConsent(req, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }
        const approved = await oauth.approveConsent(req, handle);
        const verifier = crypto.randomUUID() + crypto.randomUUID();
        const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
        headers.set("Location", authorizeUrl({ clientId: env.SPOTIFY_CLIENT_ID, redirectUri, state, challenge: await s256(verifier) }));
        return new Response(null, { status: 302, headers });
      }

      if (url.pathname === "/callback") {
        const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
        const code = url.searchParams.get("code");
        if (url.searchParams.get("error") || !code) {
          headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
          return new Response(null, { status: 302, headers });
        }
        const tok = await exchangeCode(code, data.verifier, redirectUri, env.SPOTIFY_CLIENT_ID, env.SPOTIFY_CLIENT_SECRET);
        const me = await new Spotify(tok.access_token).get<{ id: string }>("/me");
        if (me.id !== env.ALLOWED_SPOTIFY_USER_ID) {
          return html("<h1>Not allowed</h1><p>This server only accepts its owner's Spotify account.</p>", 403, headers);
        }
        const props: Props = {
          spotifyUserId: me.id,
          accessToken: tok.access_token,
          refreshToken: tok.refresh_token ?? "",
          expiresAt: Date.now() + tok.expires_in * 1000,
        };
        const { redirectTo } = await oauth.completeAuthorization({
          request: original,
          userId: me.id,
          metadata: {},
          scope: original.scope,
          props,
        });
        headers.set("Location", redirectTo);
        return new Response(null, { status: 302, headers });
      }
    } catch (e) {
      console.error("auth error", e instanceof Error ? e.message : e);
      return html("<h1>Sign-in failed</h1><p>Start the connection again from Claude.</p>", 400);
    }
    return new Response("Not found", { status: 404 });
  },
};

export { OAuthError };
