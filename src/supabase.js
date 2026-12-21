import { SUPABASE_URL, SUPABASE_ANON_KEY, FUNCTIONS_BASE } from './config.js';

export function isAbortError(e) {
  return !!e && (e.name === 'AbortError' || e.code === 20 || /aborted/i.test(String(e.message || '')));
}

export function authHeaders(extra = {}) {
  return {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    ...extra,
  };
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

// Calls a Supabase PostgREST RPC (SECURITY DEFINER function) with the anon key.
export async function rpc(name, params, { signal } = {}) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params || {}),
      signal,
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new Error('Network error. Check your connection and try again.');
  }
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const msg = data && (data.message || data.error || data.hint);
    throw new Error(msg || `Server error (${res.status})`);
  }
  return Array.isArray(data) ? (data[0] ?? null) : data;
}

// Calls a Supabase Edge Function (mobile-auth / tikquick).
export async function callFunction(name, { query, body, method, signal } = {}) {
  const verb = method || (body !== undefined ? 'POST' : 'GET');
  const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
  let res;
  try {
    res = await fetch(`${FUNCTIONS_BASE}/${name}${qs}`, {
      method: verb,
      headers: authHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new Error('Network error while contacting JejeMethod servers.');
  }
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    let msg = data && (data.error || data.message);
    if (res.status === 404) {
      msg = `Service "${name}" is not deployed on Supabase yet.`;
    }
    const err = new Error(msg || `Service error (${res.status})`);
    err.status = res.status;
    err.data = data;
    err.isService = true;
    err.service = name;
    throw err;
  }
  if (!data) throw new Error(`Empty response from ${name}.`);
  return data;
}
