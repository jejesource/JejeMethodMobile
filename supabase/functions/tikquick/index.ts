// ════════════════════════════════════════════════════════════════════════
// JejeMethod Mobile — Supabase Edge Function: tikquick
//
// Keeps the TIKQUICK API key on the server. The app never sees the key; it
// only receives short-lived single-use OTU / encoder tokens after this
// function has verified:
//   1. the HMAC login session issued by mobile-auth (username + phone ID),
//   2. the caller's device slot + credit balance via get_credits_mobile()
//      using the server-only service role key.
//
// Secrets (supabase secrets set ...):
//   TIKQUICK_API_KEY         the personal API key from https://api.tikqcapi.site/api/
//   MOBILE_SESSION_SECRET    optional; must match mobile-auth (defaults to service role key)
//
// Routes:
//   GET  ?action=ping                     -> { ok: true, key_configured }
//   POST { action: "genotu", session, username, hwid, tz }
//        -> { token, user_id }
//   POST { action: "genenc", session, username, hwid, tz, encoderserver?: "vapi2" }
//        -> { token, encoder_server }
// ════════════════════════════════════════════════════════════════════════

import {
  corsHeaders,
  json,
  env,
  errorMessage,
  sessionSecret,
  verifySession,
  callServiceRpc,
  isMissingFunction,
  MIGRATION_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
} from "../_shared/mobile.ts";

const PASSPORT_BASE = (env("TIKQUICK_PASSPORT_BASE") || "https://api.tikqcapi.site")
  .replace(/\/+$/, "");

type CreditsResult = {
  valid?: boolean;
  error?: string;
  hint?: string;
  message?: string;
  credits?: number;
  cost_per_method?: number;
  is_admin?: boolean;
  plan?: string;
  reset_at?: string | null;
  weekly_allowance?: number;
};

function requireApiKey(): string {
  return env("TIKQUICK_API_KEY");
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method === "GET") {
    const action = new URL(req.url).searchParams.get("action") || "ping";
    if (action === "ping") {
      return json({ ok: true, service: "tikquick", key_configured: Boolean(requireApiKey()) });
    }
    return json({ error: "Unknown action." }, 404);
  }

  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);

  try {
    const apiKey = requireApiKey();
    if (!apiKey) {
      return json({ error: "TIKQUICK_API_KEY is not configured on the tikquick function yet." }, 503);
    }

    const secret = sessionSecret();
    if (!secret) {
      return json(
        { error: "Server is not configured. Set MOBILE_SESSION_SECRET or make SUPABASE_SERVICE_ROLE_KEY available." },
        503,
      );
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed = await req.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch (_) {
      return json({ error: "Invalid JSON body." }, 400);
    }

    const action = String(body.action || "");
    if (action !== "genotu" && action !== "genenc") {
      return json({ error: "Unknown action. Use genotu or genenc." }, 400);
    }

    // ── 0) Verify the signed login session ─────────────────────────────
    const session = await verifySession(String(body.session || ""), secret);
    if (!session) return json({ error: SESSION_EXPIRED_MESSAGE }, 401);

    const username = String(body.username || "").trim().toLowerCase();
    const hwid = String(body.hwid || "").trim().toLowerCase();
    const tz = String(body.tz || "UTC").trim().slice(0, 64) || "UTC";
    if (!username || !hwid) return json({ error: "Please log in with Discord again." }, 401);
    if (session.u !== username || session.h !== hwid) {
      return json(
        { error: "Your login session does not match this account. Please log in with Discord again." },
        401,
      );
    }

    let encoderserver = "";
    if (action === "genenc") {
      encoderserver = String(body.encoderserver || "").trim();
      // Docs: leave it off for vapi, send "vapi2" only for vapi2.
      if (encoderserver && encoderserver !== "vapi2") {
        return json({ error: "Only encoderserver=vapi2 is supported." }, 400);
      }
    }

    // ── 1) Verify the phone slot and credit balance ─────────────────────
    const rpc = await callServiceRpc<CreditsResult>("get_credits_mobile", {
      p_username: session.u,
      p_hwid: session.h,
      p_tz: tz,
    });
    if (rpc.status === 0) {
      return json({ error: "Could not verify your account. Please try again." }, 502);
    }
    if (!rpc.ok) {
      if (isMissingFunction(rpc.status, rpc.data)) {
        return json({ error: MIGRATION_MESSAGE }, 503);
      }
      return json({ error: "Could not verify your account. Please try again." }, 502);
    }
    const r = rpc.data;
    if (!r) return json({ error: "Account check returned an empty response. Please try again." }, 502);
    if (r.valid !== true) {
      return json({ error: String(r.error || r.hint || r.message || "Account check failed.") }, 403);
    }

    const unlimited = Boolean(r.is_admin) || String(r.plan || "").toLowerCase() === "unlimited";
    const cost = Number(r.cost_per_method) || 10;
    const credits = Number(r.credits) || 0;
    if (!unlimited && credits < cost) {
      return json(
        {
          error: `Not enough credits: Jeje Method costs ${cost} credits and you have ${credits}.`,
          credits,
          required: cost,
          reset_at: r.reset_at ?? null,
        },
        402,
      );
    }

    // ── 2) Mint a single-use token from TIKQUICK ───────────────────────
    const endpoint = action === "genotu" ? "genotu" : "genenc";
    let mintUrl = `${PASSPORT_BASE}/passport/api/thirdparty/${endpoint}?key=${encodeURIComponent(apiKey)}`;
    if (action === "genenc" && encoderserver === "vapi2") mintUrl += "&encoderserver=vapi2";

    let res: Response;
    try {
      res = await fetch(mintUrl, { method: "GET", signal: AbortSignal.timeout(20000) });
    } catch (_) {
      return json({ error: "Could not reach the TIKQUICK API. Please try again." }, 502);
    }

    const rawText = await res.text();
    let upstream: Record<string, unknown> = {};
    try {
      upstream = JSON.parse(rawText);
    } catch (_) {
      // keep empty
    }

    if (!res.ok) {
      const upErr = String(upstream.error || upstream.message || "").trim();
      if (res.status === 429) return json({ error: "TIKQUICK API usage limit reached. Please try again later." }, 429);
      if (res.status === 403) return json({ error: "TIKQUICK API key was rejected. Please check TIKQUICK_API_KEY." }, 403);
      if (res.status === 400) return json({ error: "TIKQUICK API request was rejected." }, 400);
      return json({ error: `TIKQUICK API error (${res.status})${upErr ? ": " + upErr : ""}. Please try again.` }, 502);
    }

    if (action === "genotu") {
      if (typeof upstream.token !== "string" || typeof upstream.user_id !== "string") {
        return json({ error: "TIKQUICK API returned an unreadable token response." }, 502);
      }
      return json({ token: upstream.token, user_id: upstream.user_id });
    }

    // genenc
    if (typeof upstream.token !== "string") {
      return json({ error: "TIKQUICK API returned an unreadable encoder token response." }, 502);
    }
    const fallbackServer = encoderserver === "vapi2" ? "https://vapi2.tikqcapi.site" : "https://vapi.tikqcapi.site";
    const encoderServer =
      typeof upstream.encoder_server === "string" && upstream.encoder_server
        ? upstream.encoder_server
        : fallbackServer;
    return json({ token: upstream.token, encoder_server: encoderServer });
  } catch (e) {
    console.error("[tikquick] unexpected error:", errorMessage(e));
    return json({ error: "Unexpected server error while contacting the API." }, 500);
  }
});
