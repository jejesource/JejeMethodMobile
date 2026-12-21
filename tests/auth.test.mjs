// Unit tests for the auth / account layer (Discord OAuth state machine,
// credits mapping, stored signed session, Edge Function actions, device ID).
// Runs with a minimal in-memory localStorage shim and a mocked fetch.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  b64urlEncode,
  b64urlDecode,
  mapCredits,
  isUnlimited,
  parseNativeAuthUrl,
  startDiscordLogin,
  completeDiscordLogin,
  discardLoginState,
  getStoredUser,
  saveUser,
  logout,
  fetchCredits,
  spendCredits,
  redeemCode,
  initDeviceId,
  getDeviceId,
} from '../src/auth.js';

// ── Browser globals shim ─────────────────────────────────────────────────

function makeStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
  };
}

Object.defineProperty(globalThis, 'localStorage', {
  value: makeStorage(),
  configurable: true,
  writable: true,
});
globalThis.window = globalThis.window || {};
globalThis.window.location = { href: 'about:blank' };

function resetGlobals() {
  localStorage.clear();
  window.location.href = 'about:blank';
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Handler results: { body, status } -> JSON response, or a Response, or
// { throw: Error }. Every request is recorded for assertions.
async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { url, method, body, headers: init.headers || {} };
    calls.push(call);
    const result = await handler({ url, method, init, body });
    if (result instanceof Response) return result;
    if (result && result.throw) throw result.throw;
    return json(result.body ?? {}, result.status ?? 200);
  };
  try {
    const value = await fn(calls);
    return value;
  } finally {
    globalThis.fetch = original;
  }
}

const MIGRATION_NOT_INSTALLED =
  'Mobile backend is not installed yet — run supabase/migrations/20261222000000_mobile_devices.sql in Supabase.';
const SESSION_EXPIRED = 'Your login session has expired. Please log in with Discord again.';

function authMock({ config, complete } = {}) {
  return async ({ url, method, body }) => {
    if (url.endsWith('/functions/v1/mobile-auth?action=config') && method === 'GET') {
      return {
        body: config ?? {
          valid: true,
          client_id: 'cid-123',
          redirect_uri: 'https://app.example/auth/callback',
        },
      };
    }
    if (url.endsWith('/functions/v1/mobile-auth') && method === 'POST' && body.action === 'complete') {
      return (
        complete || {
          body: {
            valid: true,
            username: 'tester',
            session: 'signed-session-token',
            discord: {
              id: '42',
              username: 'tester',
              global_name: 'Tester',
              avatar: 'https://cdn.example/avatar.png',
            },
          },
        }
      );
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
}

// Simulates the signed-in state produced after completeDiscordLogin().
function storeSession(session = 'signed-session-token') {
  localStorage.setItem(
    'jm_user',
    JSON.stringify({
      username: 'tester',
      session,
      discord: { id: '42', username: 'tester', global_name: 'Tester', avatar: '' },
      savedAt: Date.now(),
    }),
  );
}

function storeLoginState() {
  const state = b64urlEncode(JSON.stringify({ n: 'abcdef0123456789', native: false, t: Date.now() }));
  localStorage.setItem('jm_oauth_state', state);
  return state;
}

// ── Helpers ──────────────────────────────────────────────────────────────

test('b64url encodes/decodes URL-safe values without padding', () => {
  const raw = JSON.stringify({ n: 'abc+/=', native: true, t: 123 });
  const enc = b64urlEncode(raw);
  assert.ok(!/[+/=]/.test(enc));
  assert.equal(b64urlDecode(enc), raw);
  assert.equal(b64urlDecode('%%%not-valid%%%'), '');
});

test('parseNativeAuthUrl extracts ticket/error from jejemethod:// callback', () => {
  assert.deepEqual(parseNativeAuthUrl('jejemethod://auth/callback?ticket=a.b'), {
    ticket: 'a.b',
    error: '',
  });
  assert.deepEqual(parseNativeAuthUrl('jejemethod://auth/callback?error=access_denied'), {
    ticket: '',
    error: 'access_denied',
  });
  assert.deepEqual(parseNativeAuthUrl('JEJEMETHOD://auth/callback?ticket=a.b'), {
    ticket: 'a.b',
    error: '',
  });
  assert.equal(parseNativeAuthUrl('jejemethod://auth/callback'), null);
  assert.equal(parseNativeAuthUrl('https://evil.example/auth/callback?ticket=x'), null);
  assert.equal(parseNativeAuthUrl('jejemethod://other/path?ticket=x'), null);
  assert.equal(parseNativeAuthUrl(''), null);
});

test('mapCredits maps snake_case payload to camelCase', () => {
  const status = mapCredits({
    valid: true,
    credits: 37,
    bonus_credits: 5,
    weekly_allowance: 50,
    reset_at: '2026-12-28T06:00:00+00:00',
    reset_timezone: 'Asia/Manila',
    cost_per_method: 10,
    is_admin: false,
    plan: 'plus',
    plan_expires_at: null,
  });
  assert.equal(status.valid, true);
  assert.equal(status.credits, 37);
  assert.equal(status.bonusCredits, 5);
  assert.equal(status.weeklyAllowance, 50);
  assert.equal(status.resetAt, '2026-12-28T06:00:00+00:00');
  assert.equal(status.resetTimezone, 'Asia/Manila');
  assert.equal(status.costPerMethod, 10);
  assert.equal(status.isAdmin, false);
  assert.equal(status.plan, 'plus');
  assert.equal(status.planExpiresAt, null);
  assert.equal(isUnlimited(status), false);

  const admin = mapCredits({ valid: true, credits: 0, is_admin: true, plan: 'free' });
  assert.equal(admin.plan, 'unlimited');
  assert.equal(isUnlimited(admin), true);

  const pro = mapCredits({ valid: true, credits: 10, plan: 'UNLIMITED' });
  assert.equal(isUnlimited(pro), true);

  const empty = mapCredits(null);
  assert.equal(empty.valid, false);
  assert.ok(empty.error);
  assert.equal(empty.costPerMethod, 10);
});

// ── OAuth state machine ──────────────────────────────────────────────────

test('startDiscordLogin builds the authorize URL and stores the OAuth state', async () => {
  resetGlobals();
  await withFetch(authMock(), async () => {
    await startDiscordLogin();
  });

  const redirect = new URL(window.location.href);
  assert.equal(redirect.origin + redirect.pathname, 'https://discord.com/oauth2/authorize');
  assert.equal(redirect.searchParams.get('client_id'), 'cid-123');
  assert.equal(redirect.searchParams.get('redirect_uri'), 'https://app.example/auth/callback');
  assert.equal(redirect.searchParams.get('response_type'), 'code');
  assert.equal(redirect.searchParams.get('scope'), 'identify');

  const state = redirect.searchParams.get('state');
  assert.ok(state);
  const decoded = JSON.parse(b64urlDecode(state));
  assert.equal(decoded.native, false);
  assert.equal(typeof decoded.n, 'string');
  assert.ok(decoded.n.length >= 16);
  assert.ok(decoded.t <= Date.now());

  // Stored so the app can prove this login started here when it completes.
  assert.equal(localStorage.getItem('jm_oauth_state'), state);
});

test('startDiscordLogin surfaces configuration errors and stores no state', async () => {
  resetGlobals();
  await withFetch(
    authMock({ config: { valid: false, error: 'Mobile login is not configured yet.' } }),
    async () => {
      await assert.rejects(() => startDiscordLogin(), /not configured/i);
    },
  );
  assert.equal(localStorage.getItem('jm_oauth_state'), null);
  assert.equal(window.location.href, 'about:blank');
});

test('completeDiscordLogin posts the ticket + stored state and stores the signed session', async () => {
  resetGlobals();
  const state = storeLoginState();
  let completeBody = null;

  await withFetch(
    async (req) => {
      if (req.body.action === 'complete') {
        completeBody = req.body;
        return authMock()(req);
      }
      return authMock()(req);
    },
    async () => {
      const user = await completeDiscordLogin('ticket-123');
      assert.equal(user.username, 'tester');
      assert.equal(user.session, 'signed-session-token');
      assert.equal(user.discord.global_name, 'Tester');
    },
  );

  assert.equal(completeBody.action, 'complete');
  assert.equal(completeBody.ticket, 'ticket-123');
  assert.equal(completeBody.state, state);
  assert.ok(completeBody.hwid);
  assert.equal(completeBody.hwid, localStorage.getItem('jm_device_id'));
  assert.equal(typeof completeBody.tz, 'string');

  const stored = getStoredUser();
  assert.equal(stored.username, 'tester');
  assert.equal(stored.session, 'signed-session-token');
  assert.equal(localStorage.getItem('jm_oauth_state'), null);
});

test('completeDiscordLogin requires a login started on this device before any network call', async () => {
  resetGlobals();
  let called = false;
  await withFetch(
    async () => {
      called = true;
      return { body: {} };
    },
    async () => {
      await assert.rejects(() => completeDiscordLogin('ticket-x'), /expired/i);
    },
  );
  assert.equal(called, false);
  assert.equal(getStoredUser(), null);
});

test('completeDiscordLogin rejects a refused ticket and clears the login state', async () => {
  resetGlobals();
  storeLoginState();
  await withFetch(
    authMock({
      complete: { status: 403, body: { valid: false, error: 'Account is locked to another phone!' } },
    }),
    async () => {
      await assert.rejects(() => completeDiscordLogin('ticket-x'), /locked to another phone/i);
    },
  );
  assert.equal(getStoredUser(), null);
  assert.equal(localStorage.getItem('jm_oauth_state'), null);
});

test('getStoredUser only accepts a user carrying a signed login session', () => {
  resetGlobals();
  // Legacy / incomplete record without a session is refused.
  saveUser({ username: 'abc', discord: { username: 'abc' } });
  assert.equal(getStoredUser(), null);

  saveUser({ username: 'abc', session: 'sess-1', discord: { username: 'abc' } });
  assert.equal(getStoredUser().username, 'abc');
  assert.equal(getStoredUser().session, 'sess-1');

  logout();
  assert.equal(getStoredUser(), null);
  assert.equal(localStorage.getItem('jm_user'), null);
});

test('discardLoginState forgets a half-finished login', () => {
  resetGlobals();
  storeLoginState();
  discardLoginState();
  assert.equal(localStorage.getItem('jm_oauth_state'), null);
});

// ── Session-authenticated account actions (mobile-auth Edge Function) ────

test('fetchCredits calls the credits action with the signed session', async () => {
  resetGlobals();
  storeSession();
  let sent = null;
  await withFetch(
    async (req) => {
      assert.ok(req.url.endsWith('/functions/v1/mobile-auth'));
      assert.equal(req.method, 'POST');
      sent = req.body;
      return {
        body: {
          valid: true,
          credits: 24,
          bonus_credits: 4,
          weekly_allowance: 20,
          reset_at: '2026-12-28T06:00:00+00:00',
          reset_timezone: 'UTC',
          cost_per_method: 10,
          is_admin: false,
          plan: 'free',
          plan_expires_at: null,
        },
      };
    },
    async () => {
      const status = await fetchCredits('tester');
      assert.equal(status.valid, true);
      assert.equal(status.credits, 24);
      assert.equal(status.costPerMethod, 10);
    },
  );
  assert.equal(sent.action, 'credits');
  assert.equal(sent.session, 'signed-session-token');
  assert.equal(typeof sent.tz, 'string');
});

test('fetchCredits does not call the network without a stored session', async () => {
  resetGlobals();
  let called = false;
  await withFetch(
    async () => {
      called = true;
      return { body: {} };
    },
    async () => {
      const status = await fetchCredits('tester');
      assert.equal(status.valid, false);
      assert.match(status.error, /log in/i);
    },
  );
  assert.equal(called, false);
});

test('fetchCredits explains when the mobile SQL migration has not been run', async () => {
  resetGlobals();
  storeSession();
  await withFetch(
    async () => ({ status: 503, body: { valid: false, error: MIGRATION_NOT_INSTALLED } }),
    async () => {
      const status = await fetchCredits('tester');
      assert.equal(status.valid, false);
      assert.match(status.error, /not installed/i);
      assert.match(status.error, /migration/i);
    },
  );
});

test('fetchCredits surfaces an expired login session', async () => {
  resetGlobals();
  storeSession();
  await withFetch(
    async () => ({ status: 401, body: { valid: false, error: SESSION_EXPIRED } }),
    async () => {
      const status = await fetchCredits('tester');
      assert.equal(status.valid, false);
      assert.match(status.error, /session has expired/i);
    },
  );
});

test('spendCredits calls the spend action with the amount and session', async () => {
  resetGlobals();
  storeSession('sess-spend');
  let sent = null;
  await withFetch(
    async (req) => {
      sent = req.body;
      return { body: { valid: true, credits: 14, spent: 10, cost_per_method: 10, plan: 'free' } };
    },
    async () => {
      const res = await spendCredits('tester', 10);
      assert.equal(res.valid, true);
      assert.equal(res.credits, 14);
    },
  );
  assert.equal(sent.action, 'spend');
  assert.equal(sent.amount, 10);
  assert.equal(sent.session, 'sess-spend');
});

test('redeemCode calls the redeem action with the trimmed code and session', async () => {
  resetGlobals();
  storeSession('sess-redeem');
  let sent = null;
  await withFetch(
    async (req) => {
      sent = req.body;
      return {
        body: {
          valid: true,
          kind: 'credits',
          credits: 34,
          plan: 'free',
          plan_expires_at: null,
          message: '10 credits added.',
        },
      };
    },
    async () => {
      const res = await redeemCode('tester', '  WELCOME10 ');
      assert.equal(res.valid, true);
      assert.equal(res.message, '10 credits added.');
    },
  );
  assert.equal(sent.action, 'redeem');
  assert.equal(sent.code, 'WELCOME10');
  assert.equal(sent.session, 'sess-redeem');
});

test('redeemCode reports Edge Function errors without throwing', async () => {
  resetGlobals();
  storeSession();
  await withFetch(
    async () => ({ status: 401, body: { valid: false, error: SESSION_EXPIRED } }),
    async () => {
      const res = await redeemCode('tester', 'CODE');
      assert.equal(res.valid, false);
      assert.match(res.error, /session has expired/i);
    },
  );
});

// ── Device ID ────────────────────────────────────────────────────────────

test('initDeviceId reuses a stored phone ID and getDeviceId returns it', async () => {
  resetGlobals();
  localStorage.setItem('jm_device_id', 'stored-phone-id');
  // Fresh module instance so the module-level cache is empty, like on boot.
  const fresh = await import('../src/auth.js?stored-device-test');
  const id = await fresh.initDeviceId();
  assert.equal(id, 'stored-phone-id');
  assert.equal(fresh.getDeviceId(), 'stored-phone-id');
  assert.equal(localStorage.getItem('jm_device_id'), 'stored-phone-id');
});

test('initDeviceId creates and persists an ID on first run', async () => {
  resetGlobals();
  const fresh = await import('../src/auth.js?new-device-test');
  const id = await fresh.initDeviceId();
  assert.equal(typeof id, 'string');
  assert.ok(id.length >= 8);
  assert.equal(localStorage.getItem('jm_device_id'), id);
  assert.equal(fresh.getDeviceId(), id);
});

test('getDeviceId stays stable across calls', () => {
  assert.equal(getDeviceId(), getDeviceId());
});
