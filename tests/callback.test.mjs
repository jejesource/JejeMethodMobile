// Tests for the static Discord OAuth callback page (www/auth/callback.html).
// Runs the page's inline script inside a minimal fake DOM so the PWA and
// native hand-offs are verified without a browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../www/auth/callback.html', import.meta.url), 'utf8');
const match = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(match, 'callback.html contains an inline script');
const script = match[1];

const MIGRATION_ERROR =
  'Mobile backend is not installed yet — run supabase/migrations/20261222000000_mobile_devices.sql in Supabase.';

function oauthState(native) {
  return Buffer.from(JSON.stringify({ n: 'nonce-callback-0001', native, t: 1 }), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeEl(id) {
  const listeners = {};
  return {
    id,
    textContent: '',
    hidden: true,
    href: '',
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    click() {
      for (const fn of listeners.click || []) fn();
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function runCallback(search, fetchImpl) {
  const elements = {};
  for (const id of ['title', 'msg', 'spinner', 'retry', 'manual', 'hint']) {
    elements[id] = makeEl(id);
  }
  const location = {
    search,
    href: 'https://app.example/auth/callback' + search,
    replace(url) {
      location.href = url;
      location.replaced = url;
    },
  };
  const timers = new Map();
  let nextTimer = 1;
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = {
      url,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    return await fetchImpl(call, calls.length);
  };
  const context = {
    window: { location },
    document: { getElementById: (id) => elements[id] || null },
    fetch,
    URLSearchParams,
    TextDecoder,
    Uint8Array,
    JSON,
    String,
    encodeURIComponent,
    decodeURIComponent,
    escape,
    atob,
    btoa,
    AbortController,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    console,
  };
  vm.runInNewContext(script, context);
  return { elements, location, calls, timers };
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

test('callback (PWA): exchanges the code and hands the ticket back in the URL hash', async () => {
  const state = oauthState(false);
  const run = runCallback(`?code=discord-code&state=${encodeURIComponent(state)}`, async () =>
    jsonResponse({ valid: true, ticket: 'signed.ticket' }),
  );
  await flush();

  assert.equal(run.calls.length, 1);
  const call = run.calls[0];
  assert.equal(call.url, 'https://dqntdxnoumjwqaiktlxb.supabase.co/functions/v1/mobile-auth');
  assert.equal(call.method, 'POST');
  assert.ok(call.headers.apikey);
  assert.equal(call.headers.Authorization, `Bearer ${call.headers.apikey}`);
  assert.deepEqual(call.body, { action: 'exchange', code: 'discord-code', state });

  // Raw Discord code never reaches the app; only the signed ticket does.
  assert.equal(run.location.href, '/#auth=signed.ticket');
  assert.equal(run.elements.manual.hidden, true);
  assert.equal(run.location.replaced, '/#auth=signed.ticket');
});

test('callback (native): exchanges the code, then redirects to jejemethod:// with the ticket', async () => {
  const state = oauthState(true);
  const run = runCallback(`?code=discord-code&state=${encodeURIComponent(state)}`, async () =>
    jsonResponse({ valid: true, ticket: 'signed.ticket' }),
  );
  await flush();

  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.calls[0].body, { action: 'exchange', code: 'discord-code', state });

  // The app is opened via the custom scheme after a short delay.
  assert.equal(run.location.href.startsWith('https://'), true);
  const redirect = [...run.timers.values()].find((t) => t.ms === 40);
  assert.ok(redirect, 'a 40ms redirect timer was scheduled');
  redirect.fn();
  const deepLink = 'jejemethod://auth/callback?ticket=signed.ticket';
  assert.equal(run.location.href, deepLink);
  assert.equal(run.elements.manual.href, deepLink);
  assert.equal(run.elements.manual.textContent, 'Open JejeMethod');
  assert.equal(run.elements.manual.hidden, false);
});

test('callback (PWA): a cancelled Discord login becomes #auth_error without exchanging', async () => {
  const run = runCallback(`?error=access_denied&state=${oauthState(false)}`, async () => {
    throw new Error('should not fetch');
  });
  await flush();
  assert.equal(run.calls.length, 0);
  assert.equal(run.location.href, '/#auth_error=access_denied');
});

test('callback (native): a cancelled Discord login is sent back through the URL scheme', async () => {
  const run = runCallback(`?error=access_denied&state=${oauthState(true)}`, async () => {
    throw new Error('should not fetch');
  });
  await flush();
  assert.equal(run.calls.length, 0);
  assert.equal(run.location.href.startsWith('https://'), true);
  assert.equal(run.elements.manual.href, 'jejemethod://auth/callback?error=access_denied');
  assert.equal(run.elements.spinner.hidden, true);
});

test('callback: exchange failures stay on the page with a working Try again button', async () => {
  const state = oauthState(false);
  const run = runCallback(`?code=discord-code&state=${encodeURIComponent(state)}`, async (_call, n) => {
    if (n === 1) return jsonResponse({ valid: false, error: MIGRATION_ERROR }, 503);
    return jsonResponse({ valid: true, ticket: 'retry.ticket' });
  });
  await flush();

  // Nothing was handed to the app yet; the error is shown with a retry button.
  assert.equal(run.location.href.startsWith('https://'), true);
  assert.equal(run.elements.retry.hidden, false);
  assert.equal(run.elements.spinner.hidden, true);
  assert.match(run.elements.msg.textContent, /not installed/i);

  run.elements.retry.click();
  await flush();
  assert.equal(run.calls.length, 2);
  assert.equal(run.location.href, '/#auth=retry.ticket');
});

test('callback (native): exchange failure offers retry plus a manual way back to the app', async () => {
  const run = runCallback(`?code=discord-code&state=${encodeURIComponent(oauthState(true))}`, async () =>
    jsonResponse({ valid: false, error: 'Discord login failed: invalid code' }, 400),
  );
  await flush();

  assert.equal(run.elements.retry.hidden, false);
  assert.equal(run.elements.manual.hidden, false);
  assert.match(run.elements.manual.href, /^jejemethod:\/\/auth\/callback\?error=/);
  assert.ok(![...run.timers.values()].some((t) => t.ms === 40), 'no auto-redirect on failure');
});

test('callback: network errors and a malformed state are handled without throwing', async () => {
  const state = oauthState(false);
  const run = runCallback(`?code=discord-code&state=${encodeURIComponent(state)}`, async () => {
    throw new TypeError('fetch failed');
  });
  await flush();
  assert.equal(run.elements.retry.hidden, false);
  assert.match(run.elements.msg.textContent, /could not reach the login server/i);

  const badState = runCallback('?code=discord-code&state=not-valid-state', async () => {
    throw new Error('should not fetch');
  });
  await flush();
  assert.equal(badState.calls.length, 0);
  assert.match(badState.location.href, /^\/#auth_error=/);
});

test('callback: opening the page without OAuth params does nothing', async () => {
  const run = runCallback('', async () => {
    throw new Error('should not fetch');
  });
  await flush();
  assert.equal(run.calls.length, 0);
  assert.equal(run.elements.title.textContent, 'Nothing to finish');
  assert.equal(run.elements.spinner.hidden, true);
  assert.equal(run.location.href.startsWith('https://'), true);
});
