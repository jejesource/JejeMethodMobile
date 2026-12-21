// Tests for the Supabase Edge Functions (mobile-auth + tikquick) and their
// shared HMAC token helpers. These run the real function handlers with a
// minimal Deno shim and a mocked fetch — no network, no Supabase project.
//
// Requires Node 24+ (native TypeScript type stripping for the .ts imports).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  b64urlEncode,
  b64urlDecode,
  createSession,
  verifySession,
  createTicket,
  verifyTicket,
  parseOAuthState,
  serviceHeaders,
  isMissingFunction,
  SESSION_TTL_MS,
  TICKET_TTL_MS,
  SESSION_EXPIRED_MESSAGE,
  MIGRATION_MESSAGE,
} from '../supabase/functions/_shared/mobile.ts';

// ── Environment + Deno shim (must exist before importing the functions) ──

const ENV = {
  SUPABASE_URL: 'https://proj.supabase.co',
  // Legacy Supabase service_role JWTs have three dot-separated parts, so the
  // helper sends them as both apikey and Authorization: Bearer.
  SUPABASE_SERVICE_ROLE_KEY: 'service-role.header.signature',
  MOBILE_SESSION_SECRET: 'test-session-secret-0123456789',
  DISCORD_CLIENT_ID: 'discord-client-id',
  DISCORD_CLIENT_SECRET: 'discord-client-secret',
  DISCORD_REDIRECT_URI: 'https://app.example/auth/callback',
  TIKQUICK_API_KEY: 'tq-secret-api-key',
};

let servedHandler = null;
globalThis.Deno = {
  env: { get: (name) => ENV[name] ?? '' },
  serve: (handler) => {
    servedHandler = handler;
  },
};

await import('../supabase/functions/mobile-auth/index.ts');
const mobileAuth = servedHandler;
await import('../supabase/functions/tikquick/index.ts');
const tikquick = servedHandler;

const SECRET = ENV.MOBILE_SESSION_SECRET;
const SERVICE_KEY = ENV.SUPABASE_SERVICE_ROLE_KEY;

// ── Helpers ──────────────────────────────────────────────────────────────

function makeFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = String(init.method || 'GET').toUpperCase();
    // Native fetch accepts URLSearchParams / strings / buffers as the body.
    let bodyText = '';
    if (typeof init.body === 'string') bodyText = init.body;
    else if (init.body instanceof URLSearchParams) bodyText = init.body.toString();
    let body = null;
    if (bodyText) {
      try {
        body = JSON.parse(bodyText);
      } catch (_) {
        body = null;
      }
    }
    const call = { url, method, headers: init.headers || {}, bodyText, body };
    calls.push(call);
    const out = await handler(call);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function post(url, body) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function oauthState(nonce, native = false) {
  return b64urlEncode(JSON.stringify({ n: nonce, native, t: Date.now() }));
}

async function readJson(res) {
  return JSON.parse(await res.text());
}

// ── Shared HMAC token helpers ────────────────────────────────────────────

test('shared helpers: b64url round-trips UTF-8 and rejects garbage', () => {
  const text = 'héllo ✓ world';
  const enc = b64urlEncode(text);
  assert.ok(!/[+/=]/.test(enc));
  assert.equal(new TextDecoder().decode(b64urlDecode(enc)), text);
  assert.equal(b64urlDecode('%%%'), null);
});

test('shared helpers: sessions round-trip, are bound to secret, TTL and token kind', async () => {
  const token = await createSession('Tester', 'Phone-1', SECRET);
  const session = await verifySession(token, SECRET);
  assert.equal(session.u, 'tester');
  assert.equal(session.h, 'phone-1');
  assert.ok(session.exp > Date.now() + SESSION_TTL_MS - 5000);

  // Wrong secret, tampered payload, expired, and wrong token kind are refused.
  assert.equal(await verifySession(token, 'other-secret'), null);
  const [body, sig] = token.split('.');
  const forged = b64urlEncode(JSON.stringify({ u: 'admin', h: 'phone-1', exp: Date.now() + 100000 }));
  assert.equal(await verifySession(`${forged}.${sig}`, SECRET), null);
  assert.equal(await verifySession(`${body}.${sig.slice(0, -2)}xx`, SECRET), null);
  const expired = await createSession('tester', 'phone-1', SECRET, -1);
  assert.equal(await verifySession(expired, SECRET), null);

  const ticket = await createTicket(
    { did: '42', un: 'tester', gn: 'Tester', av: 'hash', n: 'nonce-12345678', native: true },
    SECRET,
  );
  assert.equal(await verifySession(ticket, SECRET), null);
  assert.equal(await verifyTicket(token, SECRET), null);
});

test('shared helpers: tickets round-trip with nonce + native flag and expire', async () => {
  const ticket = await createTicket(
    { did: '42', un: 'tester', gn: 'Tester', av: 'hash', n: 'nonce-12345678', native: true },
    SECRET,
  );
  const verified = await verifyTicket(ticket, SECRET);
  assert.equal(verified.did, '42');
  assert.equal(verified.un, 'tester');
  assert.equal(verified.gn, 'Tester');
  assert.equal(verified.n, 'nonce-12345678');
  assert.equal(verified.native, true);
  assert.ok(verified.exp > Date.now() + TICKET_TTL_MS - 5000);
  assert.equal(await verifyTicket(ticket, 'other-secret'), null);

  const expired = await createTicket(
    { did: '42', un: '', gn: '', av: '', n: 'nonce-12345678', native: false },
    SECRET,
    -1,
  );
  assert.equal(await verifyTicket(expired, SECRET), null);
});

test('shared helpers: parseOAuthState validates base64url state and nonce length', () => {
  assert.deepEqual(parseOAuthState(oauthState('nonce-12345678', true)), {
    n: 'nonce-12345678',
    native: true,
  });
  assert.deepEqual(parseOAuthState(oauthState('nonce-12345678')), {
    n: 'nonce-12345678',
    native: false,
  });
  assert.equal(parseOAuthState(oauthState('short')), null);
  assert.equal(parseOAuthState(''), null);
  assert.equal(parseOAuthState('not-valid-base64!'), null);
  assert.equal(parseOAuthState(b64urlEncode('{"n":123}')), null);
});

test('shared helpers: service headers + missing-migration detection', () => {
  const jwtKey = 'aaa.bbb.ccc';
  assert.deepEqual(serviceHeaders(jwtKey), { apikey: jwtKey, Authorization: `Bearer ${jwtKey}` });
  assert.deepEqual(serviceHeaders('sb_secret_xyz'), { apikey: 'sb_secret_xyz' });
  assert.equal(isMissingFunction(404, null), true);
  assert.equal(isMissingFunction(400, { code: 'PGRST202', message: 'Could not find the function' }), true);
  assert.equal(isMissingFunction(400, { message: 'something else' }), false);
});

// ── mobile-auth: OAuth exchange + complete ───────────────────────────────

const STATE_NONCE = 'nonce-mobile-auth-0001';

function discordFetch(overrides = {}) {
  return async (call) => {
    if (call.url === 'https://discord.com/api/v10/oauth2/token') {
      if (overrides.token) return overrides.token;
      return { body: { access_token: 'discord-access-token', token_type: 'Bearer' } };
    }
    if (call.url === 'https://discord.com/api/v10/users/@me') {
      if (overrides.me) return overrides.me;
      return {
        body: { id: '42', username: 'tester', global_name: 'Tester', avatar: 'avatar-hash' },
      };
    }
    if (call.url === 'https://proj.supabase.co/rest/v1/rpc/discord_login_mobile') {
      if (overrides.login) return overrides.login;
      return { body: { valid: true, username: 'tester', last_login: '2026-12-22T00:00:00Z' } };
    }
    if (call.url.startsWith('https://proj.supabase.co/rest/v1/rpc/')) {
      const name = call.url.split('/').pop();
      if (overrides.rpc && overrides.rpc[name]) return overrides.rpc[name];
      return { body: { valid: true } };
    }
    throw new Error(`Unexpected request: ${call.method} ${call.url}`);
  };
}

test('mobile-auth: GET config and OPTIONS CORS', async () => {
  const options = await mobileAuth(
    new Request('https://fn.example/mobile-auth', { method: 'OPTIONS' }),
  );
  assert.equal(options.headers.get('Access-Control-Allow-Origin'), '*');

  const res = await mobileAuth(new Request('https://fn.example/mobile-auth?action=config'));
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), {
    valid: true,
    client_id: 'discord-client-id',
    redirect_uri: 'https://app.example/auth/callback',
  });

  const saved = ENV.DISCORD_CLIENT_SECRET;
  delete ENV.DISCORD_CLIENT_SECRET;
  try {
    const bad = await mobileAuth(new Request('https://fn.example/mobile-auth?action=config'));
    assert.equal(bad.status, 503);
    assert.match((await readJson(bad)).error, /not configured/i);
  } finally {
    ENV.DISCORD_CLIENT_SECRET = saved;
  }
});

test('mobile-auth: exchange trades a Discord code for a signed ticket bound to the state nonce', async () => {
  const state = oauthState(STATE_NONCE);
  const mock = makeFetch(discordFetch());
  try {
    const res = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'exchange', code: 'discord-code', state }),
    );
    assert.equal(res.status, 200);
    const data = await readJson(res);
    assert.equal(data.valid, true);
    assert.equal(typeof data.ticket, 'string');

    // Discord code exchange used the confidential client + exact redirect URI.
    const tokenCall = mock.calls.find((c) => c.url === 'https://discord.com/api/v10/oauth2/token');
    const form = new URLSearchParams(tokenCall.bodyText);
    assert.equal(form.get('client_id'), 'discord-client-id');
    assert.equal(form.get('client_secret'), 'discord-client-secret');
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), 'discord-code');
    assert.equal(form.get('redirect_uri'), 'https://app.example/auth/callback');
    assert.ok(!JSON.stringify(data).includes('discord-access-token'));

    const ticket = await verifyTicket(data.ticket, SECRET);
    assert.equal(ticket.did, '42');
    assert.equal(ticket.un, 'tester');
    assert.equal(ticket.gn, 'Tester');
    assert.equal(ticket.av, 'avatar-hash');
    assert.equal(ticket.n, STATE_NONCE);
    assert.equal(ticket.native, false);
  } finally {
    mock.restore();
  }
});

test('mobile-auth: exchange refuses bad codes and invalid states', async () => {
  const state = oauthState(STATE_NONCE);
  const mock = makeFetch(async (call) => {
    if (call.url === 'https://discord.com/api/v10/oauth2/token') {
      return {
        status: 400,
        body: { error: 'invalid_grant', error_description: 'This code has expired' },
      };
    }
    throw new Error(`Unexpected request: ${call.url}`);
  });
  try {
    const res = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'exchange', code: 'old-code', state }),
    );
    assert.equal(res.status, 400);
    const data = await readJson(res);
    assert.equal(data.valid, false);
    assert.match(data.error, /expired/i);
  } finally {
    mock.restore();
  }

  const clean = makeFetch(discordFetch());
  try {
    const badState = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'exchange', code: 'c', state: 'garbage!' }),
    );
    assert.equal(badState.status, 400);
    const noCode = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'exchange', code: '', state }),
    );
    assert.equal(noCode.status, 400);
    assert.equal(clean.calls.length, 0);
  } finally {
    clean.restore();
  }
});

test('mobile-auth: complete verifies ticket + state, binds the phone and issues a session', async () => {
  const state = oauthState(STATE_NONCE, true);
  const ticket = await createTicket(
    { did: '42', un: 'tester', gn: 'Tester', av: 'avatar-hash', n: STATE_NONCE, native: true },
    SECRET,
  );
  const mock = makeFetch(discordFetch());
  try {
    const res = await mobileAuth(
      post('https://fn.example/mobile-auth', {
        action: 'complete',
        ticket,
        state,
        hwid: 'Phone-1',
        tz: 'Asia/Manila',
      }),
    );
    assert.equal(res.status, 200);
    const data = await readJson(res);
    assert.equal(data.valid, true);
    assert.equal(data.username, 'tester');
    assert.equal(data.discord.id, '42');
    assert.equal(data.discord.global_name, 'Tester');
    assert.equal(data.discord.avatar, 'https://cdn.discordapp.com/avatars/42/avatar-hash.png?size=128');

    // Service-role call to the revoked-from-anon mobile RPC.
    const rpc = mock.calls.find((c) => c.url.endsWith('/rpc/discord_login_mobile'));
    assert.equal(rpc.headers.apikey, SERVICE_KEY);
    assert.equal(rpc.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.deepEqual(rpc.body, {
      p_discord_id: '42',
      p_discord_username: 'tester',
      p_global_name: 'Tester',
      p_hwid: 'phone-1',
    });

    const session = await verifySession(data.session, SECRET);
    assert.equal(session.u, 'tester');
    assert.equal(session.h, 'phone-1');
  } finally {
    mock.restore();
  }
});

test('mobile-auth: complete refuses a ticket for another state nonce and phone locks', async () => {
  const state = oauthState(STATE_NONCE);
  const otherTicket = await createTicket(
    { did: '42', un: 'tester', gn: 'Tester', av: '', n: 'nonce-someone-else', native: false },
    SECRET,
  );
  let mock = makeFetch(discordFetch());
  try {
    const mismatch = await mobileAuth(
      post('https://fn.example/mobile-auth', {
        action: 'complete',
        ticket: otherTicket,
        state,
        hwid: 'phone-1',
      }),
    );
    assert.equal(mismatch.status, 401);
    assert.equal((await readJson(mismatch)).valid, false);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }

  const ticket = await createTicket(
    { did: '42', un: 'tester', gn: 'Tester', av: '', n: STATE_NONCE, native: false },
    SECRET,
  );
  mock = makeFetch(
    discordFetch({ login: { body: { valid: false, error: 'Account is locked to another phone!' } } }),
  );
  try {
    const locked = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'complete', ticket, state, hwid: 'phone-2' }),
    );
    assert.equal(locked.status, 403);
    assert.match((await readJson(locked)).error, /locked to another phone/i);
  } finally {
    mock.restore();
  }
});

test('mobile-auth: credits, spend and redeem run through the service role with a valid session', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const mock = makeFetch(
    discordFetch({
      rpc: {
        get_credits_mobile: {
          body: { valid: true, credits: 20, cost_per_method: 10, plan: 'free', is_admin: false },
        },
        spend_credits_mobile: { body: { valid: true, credits: 10, spent: 10 } },
        redeem_code_mobile: { body: { valid: true, kind: 'credits', credits: 20, message: '10 credits added.' } },
      },
    }),
  );
  try {
    const credits = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'credits', session, tz: 'Asia/Manila' }),
    );
    assert.equal(credits.status, 200);
    assert.equal((await readJson(credits)).credits, 20);

    const spend = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'spend', session, amount: 10, tz: 'Asia/Manila' }),
    );
    assert.equal(spend.status, 200);
    assert.equal((await readJson(spend)).credits, 10);

    const redeem = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'redeem', session, code: '  WELCOME10 ' }),
    );
    assert.equal(redeem.status, 200);
    assert.equal((await readJson(redeem)).message, '10 credits added.');

    const byRpc = (name) => mock.calls.find((c) => c.url.endsWith(`/rpc/${name}`));
    assert.deepEqual(byRpc('get_credits_mobile').body, {
      p_username: 'tester',
      p_hwid: 'phone-1',
      p_tz: 'Asia/Manila',
    });
    assert.deepEqual(byRpc('spend_credits_mobile').body, {
      p_username: 'tester',
      p_hwid: 'phone-1',
      p_amount: 10,
      p_tz: 'Asia/Manila',
    });
    assert.deepEqual(byRpc('redeem_code_mobile').body, {
      p_username: 'tester',
      p_hwid: 'phone-1',
      p_code: 'WELCOME10',
    });
    for (const call of mock.calls) {
      assert.equal(call.headers.apikey, SERVICE_KEY);
      assert.equal(call.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    }
  } finally {
    mock.restore();
  }
});

test('mobile-auth: account actions reject missing, tampered or expired sessions', async () => {
  const mock = makeFetch(discordFetch());
  try {
    const missing = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'credits', tz: 'UTC' }),
    );
    assert.equal(missing.status, 401);
    assert.equal((await readJson(missing)).error, SESSION_EXPIRED_MESSAGE);

    const expired = await createSession('tester', 'phone-1', SECRET, -1);
    const res = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'spend', session: expired, amount: 10 }),
    );
    assert.equal(res.status, 401);

    const wrongSecret = await createSession('tester', 'phone-1', 'not-the-secret');
    const res2 = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'redeem', session: wrongSecret, code: 'X' }),
    );
    assert.equal(res2.status, 401);
    assert.equal(mock.calls.length, 0);

    // redeem requires a code once the session is valid.
    const session = await createSession('tester', 'phone-1', SECRET);
    const noCode = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'redeem', session, code: '   ' }),
    );
    assert.equal(noCode.status, 400);
  } finally {
    mock.restore();
  }
});

test('mobile-auth: a missing SQL migration returns 503 with the migration hint', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const mock = makeFetch(async (call) => {
    if (call.url.includes('/rest/v1/rpc/get_credits_mobile')) {
      return new Response(
        JSON.stringify({
          code: 'PGRST202',
          message: 'Could not find the function public.get_credits_mobile in the schema cache',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected request: ${call.url}`);
  });
  try {
    const res = await mobileAuth(
      post('https://fn.example/mobile-auth', { action: 'credits', session, tz: 'UTC' }),
    );
    assert.equal(res.status, 503);
    const data = await readJson(res);
    assert.equal(data.valid, false);
    assert.equal(data.error, MIGRATION_MESSAGE);
  } finally {
    mock.restore();
  }
});

// ── tikquick: session-gated token minting ────────────────────────────────

function tikquickFetch(overrides = {}) {
  return async (call) => {
    if (call.url.endsWith('/rest/v1/rpc/get_credits_mobile')) {
      if (overrides.credits) return overrides.credits;
      return {
        body: {
          valid: true,
          credits: 20,
          cost_per_method: 10,
          plan: 'free',
          is_admin: false,
          reset_at: null,
        },
      };
    }
    if (call.url.startsWith('https://api.tikqcapi.site/passport/api/thirdparty/')) {
      if (overrides.passport) return overrides.passport;
      if (call.url.includes('/genenc')) {
        return { body: { token: 'enc-token-1' } };
      }
      return { body: { token: 'otu-token-1', user_id: 'user-1' } };
    }
    throw new Error(`Unexpected request: ${call.method} ${call.url}`);
  };
}

test('tikquick: ping reports whether the API key is configured', async () => {
  const res = await tikquick(new Request('https://fn.example/tikquick?action=ping'));
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), { ok: true, service: 'tikquick', key_configured: true });
});

test('tikquick: genotu mints a token after session, phone and credit checks', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const mock = makeFetch(tikquickFetch());
  try {
    const res = await tikquick(
      post('https://fn.example/tikquick', {
        action: 'genotu',
        session,
        username: 'Tester',
        hwid: 'Phone-1',
        tz: 'Asia/Manila',
      }),
    );
    assert.equal(res.status, 200);
    const data = await readJson(res);
    assert.deepEqual(data, { token: 'otu-token-1', user_id: 'user-1' });
    assert.ok(!JSON.stringify(data).includes('tq-secret-api-key'));

    const rpc = mock.calls.find((c) => c.url.endsWith('/rpc/get_credits_mobile'));
    assert.equal(rpc.headers.apikey, SERVICE_KEY);
    assert.equal(rpc.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.deepEqual(rpc.body, { p_username: 'tester', p_hwid: 'phone-1', p_tz: 'Asia/Manila' });

    const mint = mock.calls.find((c) => c.url.includes('/passport/api/thirdparty/genotu'));
    assert.equal(mint.url, 'https://api.tikqcapi.site/passport/api/thirdparty/genotu?key=tq-secret-api-key');
  } finally {
    mock.restore();
  }
});

test('tikquick: genenc forwards encoderserver only for vapi2 and never exposes the API key', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const mock = makeFetch(tikquickFetch());
  try {
    const v2 = await tikquick(
      post('https://fn.example/tikquick', {
        action: 'genenc',
        session,
        username: 'tester',
        hwid: 'phone-1',
        tz: 'UTC',
        encoderserver: 'vapi2',
      }),
    );
    assert.equal(v2.status, 200);
    assert.deepEqual(await readJson(v2), {
      token: 'enc-token-1',
      encoder_server: 'https://vapi2.tikqcapi.site',
    });
    const mintV2 = mock.calls.find((c) => c.url.includes('/thirdparty/genenc'));
    assert.match(mintV2.url, /[?&]encoderserver=vapi2(&|$)/);

    const v1 = await tikquick(
      post('https://fn.example/tikquick', {
        action: 'genenc',
        session,
        username: 'tester',
        hwid: 'phone-1',
        tz: 'UTC',
      }),
    );
    assert.equal(v1.status, 200);
    assert.deepEqual(await readJson(v1), {
      token: 'enc-token-1',
      encoder_server: 'https://vapi.tikqcapi.site',
    });
    const mintCalls = mock.calls.filter((c) => c.url.includes('/thirdparty/genenc'));
    assert.ok(!mintCalls[1].url.includes('encoderserver'));

    const badServer = await tikquick(
      post('https://fn.example/tikquick', {
        action: 'genenc',
        session,
        username: 'tester',
        hwid: 'phone-1',
        tz: 'UTC',
        encoderserver: 'evil.example',
      }),
    );
    assert.equal(badServer.status, 400);
  } finally {
    mock.restore();
  }
});

test('tikquick: rejects missing or mismatched sessions before calling any upstream', async () => {
  const valid = await createSession('tester', 'phone-1', SECRET);
  const wrongUser = await createSession('someone-else', 'phone-1', SECRET);
  const wrongDevice = await createSession('tester', 'other-phone', SECRET);
  const forged = await createSession('tester', 'phone-1', 'wrong-secret');
  const mock = makeFetch(tikquickFetch());
  try {
    const cases = [
      { session: '', username: 'tester', hwid: 'phone-1' },
      { session: 'not.a.valid-token', username: 'tester', hwid: 'phone-1' },
      { session: forged, username: 'tester', hwid: 'phone-1' },
      { session: wrongUser, username: 'tester', hwid: 'phone-1' },
      { session: wrongDevice, username: 'tester', hwid: 'phone-1' },
      { session: valid, username: 'tester', hwid: 'phone-2' },
      { session: valid, username: 'admin', hwid: 'phone-1' },
    ];
    for (const body of cases) {
      const res = await tikquick(post('https://fn.example/tikquick', { action: 'genotu', ...body, tz: 'UTC' }));
      assert.equal(res.status, 401, JSON.stringify(body));
      assert.equal((await readJson(res)).token, undefined);
    }
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test('tikquick: enforces credits (402), allows unlimited/admin, and reports account lock', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const body = { action: 'genotu', session, username: 'tester', hwid: 'phone-1', tz: 'UTC' };

  let mock = makeFetch(
    tikquickFetch({
      credits: {
        body: {
          valid: true,
          credits: 5,
          cost_per_method: 10,
          plan: 'free',
          is_admin: false,
          reset_at: '2026-12-28T06:00:00+00:00',
        },
      },
    }),
  );
  try {
    const res = await tikquick(post('https://fn.example/tikquick', body));
    assert.equal(res.status, 402);
    const data = await readJson(res);
    assert.match(data.error, /Not enough credits/i);
    assert.equal(data.credits, 5);
    assert.ok(!mock.calls.some((c) => c.url.includes('/thirdparty/')));
  } finally {
    mock.restore();
  }

  // Unlimited plan with 0 credits still gets a token.
  mock = makeFetch(
    tikquickFetch({
      credits: { body: { valid: true, credits: 0, cost_per_method: 10, plan: 'unlimited', is_admin: false } },
    }),
  );
  try {
    const res = await tikquick(post('https://fn.example/tikquick', body));
    assert.equal(res.status, 200);
  } finally {
    mock.restore();
  }

  // Admin flag is also unlimited.
  mock = makeFetch(
    tikquickFetch({
      credits: { body: { valid: true, credits: 0, cost_per_method: 10, plan: 'free', is_admin: true } },
    }),
  );
  try {
    const res = await tikquick(post('https://fn.example/tikquick', body));
    assert.equal(res.status, 200);
  } finally {
    mock.restore();
  }

  // A phone lock returned by the RPC blocks token minting.
  mock = makeFetch(
    tikquickFetch({
      credits: { body: { valid: false, error: 'Account is locked to another phone!' } },
    }),
  );
  try {
    const res = await tikquick(post('https://fn.example/tikquick', body));
    assert.equal(res.status, 403);
    assert.match((await readJson(res)).error, /locked to another phone/i);
    assert.ok(!mock.calls.some((c) => c.url.includes('/thirdparty/')));
  } finally {
    mock.restore();
  }
});

test('tikquick: maps upstream errors and missing migration safely', async () => {
  const session = await createSession('tester', 'phone-1', SECRET);
  const body = { action: 'genotu', session, username: 'tester', hwid: 'phone-1', tz: 'UTC' };

  const scenarios = [
    [{ passport: { status: 429, body: { error: 'rate limited' } } }, 429, /usage limit/i],
    [{ passport: { status: 403, body: { error: 'bad key' } } }, 403, /API key was rejected/i],
    [{ passport: { status: 500, body: { error: 'boom' } } }, 502, /TIKQUICK API error/i],
    [{ passport: { body: { nope: true } } }, 502, /unreadable token/i],
  ];
  for (const [overrides, status, pattern] of scenarios) {
    const mock = makeFetch(tikquickFetch(overrides));
    try {
      const res = await tikquick(post('https://fn.example/tikquick', body));
      assert.equal(res.status, status);
      assert.match((await readJson(res)).error, pattern);
    } finally {
      mock.restore();
    }
  }

  // Missing SQL migration -> 503 migration hint, no token.
  let mock = makeFetch(
    tikquickFetch({
      credits: {
        status: 404,
        body: { code: 'PGRST202', message: 'Could not find the function public.get_credits_mobile' },
      },
    }),
  );
  try {
    const res = await tikquick(post('https://fn.example/tikquick', body));
    assert.equal(res.status, 503);
    assert.equal((await readJson(res)).error, MIGRATION_MESSAGE);
  } finally {
    mock.restore();
  }

  // Unknown action / method.
  mock = makeFetch(tikquickFetch());
  try {
    const badAction = await tikquick(post('https://fn.example/tikquick', { action: 'dropdb' }));
    assert.equal(badAction.status, 400);
    const notAllowed = await tikquick(new Request('https://fn.example/tikquick', { method: 'PUT' }));
    assert.equal(notAllowed.status, 405);
  } finally {
    mock.restore();
  }
});
