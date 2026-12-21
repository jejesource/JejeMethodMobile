import { Device } from '@capacitor/device';
import { callFunction } from './supabase.js';
import { isNative, openExternalBrowser, onAppUrlOpen, getInitialUrl } from './native.js';

const K_DEVICE = 'jm_device_id';
const K_USER = 'jm_user';
const K_STATE = 'jm_oauth_state';

let cachedDeviceId = null;

function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  if (globalThis.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function newUuid() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase();
  }
  return randomHex(16);
}

function readStoredDeviceId() {
  try {
    const id = localStorage.getItem(K_DEVICE);
    return id ? String(id).trim().toLowerCase() : null;
  } catch (_) {
    return null;
  }
}

function rememberDeviceId(id) {
  const normalized = String(id).trim().toLowerCase();
  cachedDeviceId = normalized;
  try {
    localStorage.setItem(K_DEVICE, normalized);
  } catch (_) {}
  return normalized;
}

// Stable per-install phone ID. Sent as the HWID for the mobile device slot
// (users.mobile_hwid) — separate from the desktop PC's HWID (users.hwid).
// On the native app we prefer Capacitor's persistent device ID (stored in the
// app container, survives app updates); the PWA falls back to localStorage.
// Call initDeviceId() once during boot before any account request.
export async function initDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  const stored = readStoredDeviceId();
  if (stored) {
    cachedDeviceId = stored;
    return stored;
  }
  let fromPlugin = '';
  try {
    const info = await Device.getId();
    if (info && info.identifier) fromPlugin = String(info.identifier).trim().toLowerCase();
  } catch (_) {}
  return rememberDeviceId(fromPlugin || newUuid());
}

// Synchronous accessor for later calls (returns a new UUID if boot somehow
// could not initialise the real one).
export function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  const stored = readStoredDeviceId();
  if (stored) {
    cachedDeviceId = stored;
    return stored;
  }
  return rememberDeviceId(newUuid());
}

export function getTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (_) {
    return 'UTC';
  }
}

export function getStoredUser() {
  try {
    const raw = localStorage.getItem(K_USER);
    if (!raw) return null;
    const u = JSON.parse(raw);
    // A stored session without its signed login session is not usable; the
    // user is sent back to the Discord login screen.
    return u && u.username && u.session ? u : null;
  } catch (_) {
    return null;
  }
}

export function saveUser(user) {
  try {
    localStorage.setItem(K_USER, JSON.stringify(user));
  } catch (_) {}
}

export function clearUser() {
  try {
    localStorage.removeItem(K_USER);
  } catch (_) {}
}

export function mapCredits(r) {
  if (!r) {
    return {
      valid: false,
      error: 'Empty response from server.',
      credits: 0,
      bonusCredits: 0,
      weeklyAllowance: 20,
      resetAt: null,
      resetTimezone: getTimezone(),
      costPerMethod: 10,
      isAdmin: false,
      plan: 'free',
      planExpiresAt: null,
    };
  }
  const isAdmin = !!r.is_admin;
  const plan = isAdmin ? 'unlimited' : String(r.plan || 'free').toLowerCase();
  return {
    valid: r.valid !== false,
    error: r.error || r.message || r.hint || null,
    credits: Number(r.credits) || 0,
    bonusCredits: Number(r.bonus_credits) || 0,
    weeklyAllowance: Number(r.weekly_allowance) || 20,
    resetAt: r.reset_at || null,
    resetTimezone: r.reset_timezone || getTimezone(),
    costPerMethod: Number(r.cost_per_method) || 10,
    isAdmin,
    plan,
    planExpiresAt: r.plan_expires_at || null,
  };
}

export function isUnlimited(status) {
  return !!(status && (status.isAdmin || String(status.plan || '').toLowerCase() === 'unlimited'));
}

const SESSION_EXPIRED = 'Your login session has expired. Please log in with Discord again.';

// Calls a session-authenticated action on the mobile-auth Edge Function.
// The signed session token (issued at Discord login) must match the phone's
// device ID; the database RPCs behind it are not reachable with the anon key.
async function callAccount(action, fields) {
  const stored = getStoredUser();
  if (!stored || !stored.session) {
    const err = new Error(SESSION_EXPIRED);
    err.sessionExpired = true;
    throw err;
  }
  return await callFunction('mobile-auth', {
    body: { action, session: stored.session, tz: getTimezone(), ...fields },
  });
}

function errorText(e, fallback) {
  return String((e && e.message) || fallback || 'Network error. Check your connection.');
}

export async function fetchCredits(username) {
  const stored = getStoredUser();
  const name = username || (stored && stored.username);
  if (!name) return { ...mapCredits(null), error: 'Not logged in.' };
  if (!stored || !stored.session) return { ...mapCredits(null), error: SESSION_EXPIRED };
  try {
    const r = await callAccount('credits', {});
    return mapCredits(r);
  } catch (e) {
    const msg = errorText(e, 'Network error! Check your connection.');
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
      return { ...mapCredits(null), error: 'Network error! Check your connection.' };
    }
    return { ...mapCredits(null), error: msg };
  }
}

export async function spendCredits(username, amount) {
  try {
    const r = await callAccount('spend', { amount: Number(amount) || 10 });
    return mapCredits(r);
  } catch (e) {
    return { ...mapCredits(null), error: errorText(e, 'Network error while deducting credits.') };
  }
}

export async function redeemCode(username, code) {
  try {
    const r = await callAccount('redeem', { code: String(code || '').trim() });
    if (!r) return { valid: false, error: 'Empty response from server.' };
    return r;
  } catch (e) {
    return { valid: false, error: errorText(e, 'Network error while redeeming code.') };
  }
}

// ── Discord OAuth ────────────────────────────────────────────────────────
// Flow (PWA and native IPA):
//   1. App creates an OAuth `state` ({ n: nonce, native, t }) and stores it.
//   2. Discord redirects to https://<domain>/auth/callback?code&state.
//   3. That static callback exchanges code+state through mobile-auth
//      ("exchange") and receives a short-lived signed ticket bound to `n`.
//   4. PWA:   redirects to "/#auth=<ticket>" (same-origin, in scope).
//      Native: opens "jejemethod://auth/callback?ticket=<ticket>" in Safari.
//   5. App calls mobile-auth ("complete") with ticket + stored state + phone
//      device ID -> account binding + signed login session.
// This works even though iOS keeps Safari and installed PWA storage separate:
// nothing is handed over through browser localStorage.

export function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  try {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch (_) {
    return '';
  }
}

function storeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

function storeSet(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch (_) {}
}

function storeRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch (_) {}
}

export async function startDiscordLogin() {
  const cfg = await callFunction('mobile-auth', { query: { action: 'config' } });
  if (!cfg || !cfg.client_id || !cfg.redirect_uri) {
    throw new Error((cfg && cfg.error) || 'Mobile login is not configured yet.');
  }
  const state = b64urlEncode(JSON.stringify({ n: randomHex(16), native: isNative(), t: Date.now() }));
  storeSet(K_STATE, state);
  const url =
    'https://discord.com/oauth2/authorize?' +
    new URLSearchParams({
      client_id: cfg.client_id,
      redirect_uri: cfg.redirect_uri,
      response_type: 'code',
      scope: 'identify',
      state,
      prompt: 'consent',
    }).toString();
  await openExternalBrowser(url);
}

export function hasState() {
  return !!storeGet(K_STATE);
}

export function discardLoginState() {
  storeRemove(K_STATE);
}

export async function completeDiscordLogin(ticket) {
  const expected = storeGet(K_STATE);
  if (!expected || !ticket) {
    discardLoginState();
    throw new Error('Login session expired. Please tap "Continue with Discord" again.');
  }
  let out;
  try {
    out = await callFunction('mobile-auth', {
      body: {
        action: 'complete',
        ticket: String(ticket),
        state: expected,
        hwid: getDeviceId(),
        tz: getTimezone(),
      },
    });
  } catch (e) {
    // A refused/expired ticket cannot be retried — start the login over.
    discardLoginState();
    throw e;
  }
  if (!out || out.valid !== true || !out.session || !out.username) {
    discardLoginState();
    throw new Error((out && out.error) || 'Discord login failed.');
  }
  const user = {
    username: String(out.username),
    discord: out.discord || null,
    session: String(out.session),
    savedAt: Date.now(),
  };
  saveUser(user);
  storeRemove(K_STATE);
  return user;
}

// Native (IPA) deep link sent back by the hosted callback page:
//   jejemethod://auth/callback?ticket=...   or   ...?error=<message>
export function parseNativeAuthUrl(url) {
  if (!url || !String(url).toLowerCase().startsWith('jejemethod://')) return null;
  try {
    const u = new URL(url);
    const hostPath = `${u.hostname}${u.pathname}`.toLowerCase();
    if (!hostPath.includes('auth')) return null;
    const ticket = u.searchParams.get('ticket') || '';
    const error = u.searchParams.get('error') || '';
    if (!ticket && !error) return null;
    return { ticket, error };
  } catch (_) {
    return null;
  }
}

export async function registerNativeAuthDeepLinks(handler) {
  return onAppUrlOpen(async (url) => {
    if (!isNative()) return;
    await handler(url);
  });
}

export async function getInitialLaunchUrl() {
  return await getInitialUrl();
}

export function logout() {
  clearUser();
  discardLoginState();
}
