// ════════════════════════════════════════════════════════════════════════
// JejeMethod Mobile — Supabase Edge Function: mobile-auth
//
// Handles Discord OAuth (authorization code + confidential client), phone
// device binding, login sessions, and every credit / redeem action.
//
// Secrets (supabase secrets set ...):
//   DISCORD_CLIENT_ID
//   DISCORD_CLIENT_SECRET
//   DISCORD_REDIRECT_URI   e.g. https://<your-domain>/auth/callback
//   MOBILE_SESSION_SECRET  optional; defaults to the service role key
//
// Routes:
//   GET  ?action=config
//        -> { valid, client_id, redirect_uri } | { valid:false, error }
//
//   POST { action: "exchange", code, state }
//        Exchange the Discord code server-side and return a short-lived signed
//        ticket bound to the OAuth state nonce. Called by /auth/callback.
//        -> { valid, ticket }
//
//   POST { action: "complete", ticket, state, hwid }
//        Verify the ticket + state nonce, bind the phone device slot
//        (discord_login_mobile) and issue a login session.
//        -> { valid, username, session, discord }
//
//   POST { action: "credits", session, tz }
//        -> get_credits_mobile() result
//
//   POST { action: "spend", session, amount, tz }
//        -> spend_credits_mobile() result
//
//   POST { action: "redeem", session, code }
//        -> redeem_code_mobile() result
//
// The *_mobile database functions are revoked from anon/authenticated; only
// this function (service role) can call them.
// ════════════════════════════════════════════════════════════════════════

import {
  corsHeaders,
  json,
  env,
  errorMessage,
  serviceKey,
  serviceUrl,
  sessionSecret,
  callServiceRpc,
  createSession,
  verifySession,
  createTicket,
  verifyTicket,
  parseOAuthState,
  avatarUrl,
  isMissingFunction,
  MIGRATION_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  type RpcResult,
} from "../_shared/mobile.ts";

const DISCORD_API = "https://discord.com/api/v10";

type DiscordProfile = {
  id: string;
  username?: string;
  global_name?: string | null;
  avatar?: string | null;
};

type DiscordExchange =
  | { ok: true; profile: DiscordProfile }
  | { ok: false; error: string };

async function exchangeDiscordCode(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<DiscordExchange> {
  let tokenRes: Response;
  try {
    tokenRes = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (_) {
    return { ok: false, error: "Could not reach Discord. Check your connection and try again." };
  }

  const tokenJson = await tokenRes.json().catch(() => ({} as Record<string, unknown>));
  const accessToken = (tokenJson as Record<string, unknown>).access_token;
  if (!tokenRes.ok || typeof accessToken !== "string" || !accessToken) {
    const desc =
      (tokenJson as Record<string, string>).error_description ||
      (tokenJson as Record<string, string>).error ||
      "the login code may have expired — please tap Continue with Discord again.";
    return { ok: false, error: `Discord login failed: ${desc}` };
  }

  let meRes: Response;
  try {
    meRes = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20000),
    });
  } catch (_) {
    return { ok: false, error: "Could not load your Discord profile. Check your connection." };
  }

  const du = await meRes.json().catch(() => ({} as Record<string, unknown>));
  const profile = du as DiscordProfile;
  if (!meRes.ok || !profile || typeof profile.id !== "string" || !profile.id) {
    return { ok: false, error: "Discord profile did not include a user ID." };
  }
  return { ok: true, profile };
}

type RpcFailure = { status: number; error: string };

function rpcFailure(rpc: RpcResult): RpcFailure | null {
  if (rpc.status === 0) return { status: 502, error: "Could not reach the database. Please try again." };
  if (!rpc.ok) {
    if (isMissingFunction(rpc.status, rpc.data)) return { status: 503, error: MIGRATION_MESSAGE };
    return { status: 502, error: "The database request failed. Please try again." };
  }
  if (!rpc.data) return { status: 502, error: "The database returned an empty response. Please try again." };
  return null;
}

function rpcResponse(rpc: RpcResult): Response {
  const failure = rpcFailure(rpc);
  if (failure) return json({ valid: false, error: failure.error }, failure.status);
  return json(rpc.data);
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const clientId = env("DISCORD_CLIENT_ID");
  const clientSecret = env("DISCORD_CLIENT_SECRET");
  const redirectUri = env("DISCORD_REDIRECT_URI");
  const oauthConfigured = Boolean(clientId && clientSecret && redirectUri);
  const oauthConfigError =
    "Mobile login is not configured yet. Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and DISCORD_REDIRECT_URI on the mobile-auth function.";

  const secret = sessionSecret();
  const secretMissingError =
    "Mobile login is not configured yet. Set MOBILE_SESSION_SECRET or make SUPABASE_SERVICE_ROLE_KEY available to Edge Functions.";

  try {
    // ── Public OAuth client config ──────────────────────────────────────
    if (req.method === "GET") {
      const action = new URL(req.url).searchParams.get("action") || "config";
      if (action !== "config") return json({ valid: false, error: "Unknown action." }, 404);
      if (!oauthConfigured) return json({ valid: false, error: oauthConfigError }, 503);
      return json({ valid: true, client_id: clientId, redirect_uri: redirectUri });
    }

    if (req.method !== "POST") {
      return json({ valid: false, error: "Method not allowed." }, 405);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed = await req.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch (_) {
      return json({ valid: false, error: "Invalid JSON body." }, 400);
    }

    const action = String(body.action || "");

    // ── 1) Hosted callback: Discord code -> signed ticket ───────────────
    if (action === "exchange") {
      if (!oauthConfigured) return json({ valid: false, error: oauthConfigError }, 503);
      if (!secret) return json({ valid: false, error: secretMissingError }, 503);

      const code = String(body.code || "").trim();
      const state = parseOAuthState(body.state);
      if (!code) return json({ valid: false, error: "Missing Discord authorization code." }, 400);
      if (!state) {
        return json(
          {
            valid: false,
            error: "Login session is invalid. Please go back and tap Continue with Discord again.",
          },
          400,
        );
      }

      const exchanged = await exchangeDiscordCode(code, clientId, clientSecret, redirectUri);
      if (!exchanged.ok) return json({ valid: false, error: exchanged.error }, 400);

      const profile = exchanged.profile;
      const ticket = await createTicket(
        {
          did: profile.id,
          un: profile.username || "",
          gn: profile.global_name || profile.username || "",
          av: profile.avatar || "",
          n: state.n,
          native: state.native,
        },
        secret,
      );
      return json({ valid: true, ticket });
    }

    // ── 2) App: ticket -> account binding + login session ───────────────
    if (action === "complete") {
      if (!secret) return json({ valid: false, error: secretMissingError }, 503);
      if (!serviceKey() || !serviceUrl()) {
        return json(
          {
            valid: false,
            error:
              "The database service key is not available to the Edge Function. Check SUPABASE_SERVICE_ROLE_KEY.",
          },
          503,
        );
      }

      const state = parseOAuthState(body.state);
      const ticket = await verifyTicket(String(body.ticket || ""), secret);
      const hwid = String(body.hwid || "").trim().toLowerCase();
      if (!ticket || !state || ticket.n !== state.n) {
        return json(
          {
            valid: false,
            error: "Your Discord login has expired. Please tap Continue with Discord again.",
          },
          401,
        );
      }
      if (!hwid) return json({ valid: false, error: "Missing phone device ID." }, 400);

      const rpc = await callServiceRpc("discord_login_mobile", {
        p_discord_id: ticket.did,
        p_discord_username: ticket.un,
        p_global_name: ticket.gn,
        p_hwid: hwid,
      });
      const failure = rpcFailure(rpc);
      if (failure) return json({ valid: false, error: failure.error }, failure.status);
      const r = rpc.data || {};
      if (r.valid !== true) {
        return json(
          { valid: false, error: String(r.error || r.message || "Could not sync your Discord account.") },
          403,
        );
      }

      const username = String(r.username || "").trim().toLowerCase();
      if (!username) return json({ valid: false, error: "The database returned an invalid username." }, 502);

      const session = await createSession(username, hwid, secret);
      return json({
        valid: true,
        username,
        session,
        discord: {
          id: ticket.did,
          username: ticket.un,
          global_name: ticket.gn,
          avatar: avatarUrl(ticket.did, ticket.av),
          last_login: r.last_login ?? null,
        },
      });
    }

    // ── 3) Session-authenticated actions ────────────────────────────────
    if (!secret) return json({ valid: false, error: secretMissingError }, 503);
    const session = await verifySession(String(body.session || ""), secret);
    if (!session) return json({ valid: false, error: SESSION_EXPIRED_MESSAGE }, 401);

    const tz = String(body.tz || "UTC").trim().slice(0, 64) || "UTC";

    if (action === "credits") {
      const rpc = await callServiceRpc("get_credits_mobile", {
        p_username: session.u,
        p_hwid: session.h,
        p_tz: tz,
      });
      return rpcResponse(rpc);
    }

    if (action === "spend") {
      const amount = Math.max(1, Math.min(1000, Math.round(Number(body.amount) || 10)));
      const rpc = await callServiceRpc("spend_credits_mobile", {
        p_username: session.u,
        p_hwid: session.h,
        p_amount: amount,
        p_tz: tz,
      });
      return rpcResponse(rpc);
    }

    if (action === "redeem") {
      const code = String(body.code || "").trim();
      if (!code) return json({ valid: false, error: "Enter a redeem code first." }, 400);
      const rpc = await callServiceRpc("redeem_code_mobile", {
        p_username: session.u,
        p_hwid: session.h,
        p_code: code,
      });
      return rpcResponse(rpc);
    }

    return json({ valid: false, error: "Unknown action." }, 400);
  } catch (e) {
    console.error("[mobile-auth] unexpected error:", errorMessage(e));
    return json({ valid: false, error: "Unexpected login error. Please try again." }, 500);
  }
});
