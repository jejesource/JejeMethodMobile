// ════════════════════════════════════════════════════════════════════════
// JejeMethod Mobile — shared helpers for the mobile-auth & tikquick
// Supabase Edge Functions.
//
// Nothing in this file is shipped to the browser. It holds:
//   • CORS + JSON response helpers
//   • Service-role config (SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SECRET_KEYS)
//   • HMAC-signed tokens:
//       - OAuth tickets (10 min)  : Discord profile + OAuth state nonce,
//                                   created by the hosted callback page and
//                                   redeemed once by the app.
//       - login sessions (30 days): username + phone device ID, sent by the
//                                   app to authenticated Edge Function actions.
//   • callServiceRpc(): PostgREST RPC calls made with the server-only key.
//     The *_mobile database functions are revoked from anon/authenticated,
//     so they can ONLY be called through these Edge Functions.
//
// Secrets (supabase secrets set ...):
//   MOBILE_SESSION_SECRET   optional; defaults to the service role key
// ════════════════════════════════════════════════════════════════════════

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const TICKET_TTL_MS = 10 * 60 * 1000; // 10 minutes

export const SESSION_EXPIRED_MESSAGE =
  "Your login session has expired. Please log in with Discord again.";
export const MIGRATION_MESSAGE =
  "Mobile backend is not installed yet — run supabase/migrations/20261222000000_mobile_devices.sql in Supabase.";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function env(name: string): string {
  return (Deno.env.get(name) ?? "").trim();
}

// ── Service role config ──────────────────────────────────────────────────

function readServiceKey(): string {
  const direct = env("SUPABASE_SERVICE_ROLE_KEY");
  if (direct) return direct;
  const bundled = env("SUPABASE_SECRET_KEYS");
  if (!bundled) return "";
  try {
    const parsed = JSON.parse(bundled);
    if (!parsed || typeof parsed !== "object") return "";
    const record = parsed as Record<string, unknown>;
    if (typeof record.default === "string" && record.default.trim()) return record.default.trim();
    for (const value of Object.values(record)) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  } catch (_) {
    // ignore malformed env value
  }
  return "";
}

export function serviceUrl(): string {
  return env("SUPABASE_URL").replace(/\/+$/, "");
}

export function serviceKey(): string {
  return readServiceKey();
}

export function sessionSecret(): string {
  return env("MOBILE_SESSION_SECRET") || readServiceKey();
}

// PostgREST auth headers for the server-only key. Legacy service_role keys are
// JWTs (sent both as apikey and Bearer); newer sb_secret_ keys are sent as
// apikey only.
export function serviceHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { apikey: key, ...extra };
  if (key.split(".").length === 3) headers.Authorization = `Bearer ${key}`;
  return headers;
}

// ── Base64url ────────────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64urlEncode(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(input: string): Uint8Array | null {
  try {
    const clean = String(input).replace(/-/g, "+").replace(/_/g, "/");
    const pad = "=".repeat((4 - (clean.length % 4)) % 4);
    const bin = atob(clean + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (_) {
    return null;
  }
}

// ── HMAC-signed tokens ───────────────────────────────────────────────────

async function hmacKey(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signToken(payload: Record<string, unknown>, secret: string): Promise<string> {
  const body = b64urlEncode(JSON.stringify(payload));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function verifyToken(token: string, secret: string): Promise<Record<string, unknown> | null> {
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const sig = b64urlDecode(parts[1]);
  if (!sig) return null;
  try {
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify("HMAC", key, sig, encoder.encode(parts[0]));
    if (!valid) return null;
    const raw = b64urlDecode(parts[0]);
    if (!raw) return null;
    const data = JSON.parse(decoder.decode(raw));
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch (_) {
    return null;
  }
}

// ── Login sessions ───────────────────────────────────────────────────────

export type Session = { u: string; h: string; exp: number };

export async function createSession(
  username: string,
  hwid: string,
  secret: string,
  ttlMs: number = SESSION_TTL_MS,
): Promise<string> {
  return await signToken(
    { k: "s", u: username.toLowerCase(), h: hwid.toLowerCase(), exp: Date.now() + ttlMs },
    secret,
  );
}

export async function verifySession(token: string, secret: string): Promise<Session | null> {
  const payload = await verifyToken(token, secret);
  if (!payload || payload.k !== "s") return null;
  const u = typeof payload.u === "string" ? payload.u : "";
  const h = typeof payload.h === "string" ? payload.h : "";
  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  if (!u || !h || exp <= Date.now()) return null;
  return { u, h, exp };
}

// ── OAuth tickets (code was already exchanged server-side) ───────────────

export type Ticket = {
  did: string;
  un: string;
  gn: string;
  av: string;
  n: string;
  native: boolean;
  exp: number;
};

export async function createTicket(
  data: { did: string; un: string; gn: string; av: string; n: string; native: boolean },
  secret: string,
  ttlMs: number = TICKET_TTL_MS,
): Promise<string> {
  return await signToken({ k: "t", ...data, exp: Date.now() + ttlMs }, secret);
}

export async function verifyTicket(token: string, secret: string): Promise<Ticket | null> {
  const payload = await verifyToken(token, secret);
  if (!payload || payload.k !== "t") return null;
  const did = typeof payload.did === "string" ? payload.did : "";
  const n = typeof payload.n === "string" ? payload.n : "";
  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  if (!did || !n || exp <= Date.now()) return null;
  return {
    did,
    un: typeof payload.un === "string" ? payload.un : "",
    gn: typeof payload.gn === "string" ? payload.gn : "",
    av: typeof payload.av === "string" ? payload.av : "",
    n,
    native: payload.native === true,
    exp,
  };
}

// OAuth `state` created by the app: base64url(JSON { n, native, t }).
export function parseOAuthState(raw: unknown): { n: string; native: boolean } | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const bytes = b64urlDecode(raw.trim());
  if (!bytes) return null;
  try {
    const data = JSON.parse(decoder.decode(bytes));
    if (!data || typeof data !== "object") return null;
    const record = data as Record<string, unknown>;
    const n = typeof record.n === "string" ? record.n.trim() : "";
    if (n.length < 8) return null;
    return { n, native: record.native === true };
  } catch (_) {
    return null;
  }
}

export function avatarUrl(discordId: string, avatarHash: string): string {
  return avatarHash
    ? `https://cdn.discordapp.com/avatars/${discordId}/${avatarHash}.png?size=128`
    : "https://cdn.discordapp.com/embed/avatars/0.png";
}

// ── Database RPCs (service role only) ────────────────────────────────────

export type RpcResult<T = Record<string, unknown>> = {
  ok: boolean;
  status: number;
  data: T | null;
};

export async function callServiceRpc<T = Record<string, unknown>>(
  name: string,
  body: Record<string, unknown>,
): Promise<RpcResult<T>> {
  const url = serviceUrl();
  const key = serviceKey();
  if (!url || !key) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: serviceHeaders(key, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = null;
      }
    }
    if (Array.isArray(data)) data = data[0] ?? null;
    return { ok: res.ok, status: res.status, data: (data as T) ?? null };
  } catch (_) {
    return { ok: false, status: 0, data: null };
  }
}

// PostgREST answers 404/PGRST202 when the mobile SQL migration has not been run.
export function isMissingFunction(status: number, data: unknown): boolean {
  if (status === 404) return true;
  let text = "";
  try {
    text = data ? JSON.stringify(data) : "";
  } catch (_) {
    text = "";
  }
  return /PGRST202|schema cache|does not exist|Could not find the function/i.test(text);
}
