// Client for the TIKQUICK API (Optimize encoder + Orion patch server).
//
// All heavy requests go straight from the device to the public TIKQUICK
// endpoints (they allow CORS `*`). The API key never leaves Supabase: the
// `tikquick` Edge Function verifies the account + credits and mints
// short-lived single-use OTU / encoder tokens.
//
// Flow (full server-side, same API as the desktop app):
//   1. Optimize : loadz -> genenc -> /api/make -> 5MB chunks -> finish -> SSE progress -> enc_id
//   2. Patch    : genotu -> /api/upload/init (enc_id) -> /api/upload/complete -> patched MP4
//   3. Fallback : if the encoders are offline, direct chunked upload for files <= DIRECT_MAX_BYTES

import {
  PS_BASE,
  PS_BACKUP_BASES,
  ENCODER_SERVERS,
  ENC_CHUNK_BYTES,
  PS_CHUNK_BYTES,
  PS_CHUNK_CONCURRENCY,
  PS_CHUNK_RETRIES,
  ENC_CHUNK_RETRIES,
} from './config.js';
import { callFunction, isAbortError } from './supabase.js';

const METHOD = 'orion';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// ── Small helpers ────────────────────────────────────────────────────────

export function abortError() {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  return e;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    };
    function cleanup() {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Links an optional parent AbortSignal with an optional timeout.
function linkedController(signal, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let timer = null;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
  }
  return {
    ctrl,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

async function retry(fn, retries, baseMs, signal) {
  let attempt = 0;
  for (;;) {
    throwIfAborted(signal);
    try {
      return await fn(attempt);
    } catch (e) {
      if (isAbortError(e) || (signal && signal.aborted)) throw abortError();
      attempt += 1;
      if (attempt > retries) throw e;
      await sleep(baseMs * Math.pow(2, attempt - 1), signal);
    }
  }
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function safeJson(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch (_) {
    return null;
  }
}

async function safeText(res) {
  try {
    return await res.text();
  } catch (_) {
    return '';
  }
}

function apiError(prefix, status, bodyText) {
  let msg = String(bodyText || '').trim();
  try {
    const j = JSON.parse(msg);
    msg = j.error || j.message || msg;
  } catch (_) {}
  msg = msg.replace(/\s+/g, ' ').slice(0, 240);
  const e = new Error(`${prefix} failed (${status})${msg ? `: ${msg}` : ''}`);
  e.status = status;
  return e;
}

async function requestJson(url, { method = 'GET', headers, body, signal, timeoutMs = 30000 } = {}) {
  const { ctrl, cleanup, didTimeout } = linkedController(signal, timeoutMs);
  try {
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: ctrl.signal });
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      if (didTimeout()) throw new Error('The request timed out. Please try again.');
      throw new Error('Network error while contacting the TIKQUICK API.');
    }
    const text = await safeText(res);
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {}
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || text.slice(0, 240);
      const e = new Error(`Request failed (${res.status})${msg ? `: ${msg}` : ''}`);
      e.status = res.status;
      throw e;
    }
    if (!data) throw new Error('The server returned an unreadable response.');
    return data;
  } catch (e) {
    if (signal && signal.aborted) throw abortError();
    if (didTimeout()) throw new Error('The request timed out. Please try again.');
    throw e;
  } finally {
    cleanup();
  }
}

// ── Edge Function token mints (API key stays in Supabase) ────────────────

async function mintOtu(ctx) {
  if (!ctx.session) throw new Error('Please log in with Discord again.');
  const out = await callFunction('tikquick', {
    body: {
      action: 'genotu',
      session: ctx.session,
      username: ctx.username,
      hwid: ctx.hwid,
      tz: ctx.tz,
    },
    signal: ctx.signal,
  });
  if (!out || !out.token || !out.user_id) throw new Error('Could not get an API token.');
  return out;
}

async function mintEnc(ctx, serverKey) {
  if (!ctx.session) throw new Error('Please log in with Discord again.');
  const body = {
    action: 'genenc',
    session: ctx.session,
    username: ctx.username,
    hwid: ctx.hwid,
    tz: ctx.tz,
  };
  if (serverKey === 'vapi2') body.encoderserver = 'vapi2';
  const out = await callFunction('tikquick', { body, signal: ctx.signal });
  if (!out || !out.token) throw new Error('Could not get an encoder token.');
  return out;
}

function otuQuery(otu) {
  return (
    `auth_userid=${encodeURIComponent(otu.user_id)}` +
    `&auth_token=${encodeURIComponent(otu.token)}` +
    `&selectmethod=${METHOD}`
  );
}

// ── 1) Optimize encoder ──────────────────────────────────────────────────

async function probeLoad(serverKey, signal) {
  const { ctrl, cleanup } = linkedController(signal, 3500);
  try {
    const res = await fetch(`${ENCODER_SERVERS[serverKey]}/loadz`, {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await safeJson(res);
    const load = parseFloat(data && data.load);
    return Number.isFinite(load) ? load : null;
  } catch (e) {
    if (signal && signal.aborted) throw abortError();
    return null;
  } finally {
    cleanup();
  }
}

// Ask both encoder servers how loaded they are and pick the least busy one.
// Returns { name, load } or null when neither answers.
export async function chooseEncoderServer(signal) {
  const names = Object.keys(ENCODER_SERVERS); // vapi, vapi2
  const results = await Promise.all(
    names.map(async (name) => ({ name, load: await probeLoad(name, signal) }))
  );
  const available = results.filter((r) => r.load !== null);
  if (!available.length) return null;
  available.sort((a, b) => a.load - b.load);
  return available[0];
}

function parseSseEvent(rawEvent) {
  let eventName = '';
  const dataLines = [];
  for (const line of rawEvent.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!dataLines.length) return null;
  let data = null;
  try {
    data = JSON.parse(dataLines.join('\n'));
  } catch (_) {
    return null;
  }
  const ev = String((data && (data.event || data.type)) || eventName || '').toLowerCase();
  return { event: ev, data: data || {} };
}

// Reads the encoder SSE progress stream until "done" or "failed".
async function waitForEncoderDone(sseUrl, signal, onEvent) {
  const { ctrl, cleanup, didTimeout } = linkedController(signal, 25000);
  let res;
  try {
    res = await fetch(sseUrl, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: ctrl.signal,
    });
  } catch (e) {
    cleanup();
    if (signal && signal.aborted) throw abortError();
    if (didTimeout()) throw new Error('The encoder did not respond in time. Please try again.');
    throw new Error('Could not open the encoder progress stream.');
  }

  if (!res.ok || !res.body) {
    const text = await safeText(res).catch(() => '');
    cleanup();
    if (!res.ok) throw apiError('Encoder progress stream', res.status, text);
    throw new Error('Encoder progress stream is unavailable.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outcome = null;

  const handleEvent = (raw) => {
    const ev = parseSseEvent(raw);
    if (!ev) return;
    const { event, data } = ev;

    if (event === 'done') {
      const b64 = data.output_url_base64 || data.outputUrlBase64 || data.output_url;
      let outputUrl = '';
      if (typeof b64 === 'string' && b64) {
        try {
          outputUrl = /^https?:\/\//i.test(b64) ? b64 : atob(b64);
        } catch (_) {
          outputUrl = '';
        }
      }
      const encId = String(data.enc_id || data.encId || (outputUrl.match(UUID_RE) || [''])[0] || '');
      if (!outputUrl || !encId) {
        throw new Error('Encoder finished but did not return an output reference.');
      }
      outcome = { outputUrl, encId };
      return;
    }
    if (event === 'failed' || event === 'error') {
      throw new Error(String(data.error || data.message || 'The encoder job failed. Please try again.'));
    }
    if (onEvent) onEvent(ev);
  };

  try {
    let finished = false;
    while (!finished && !outcome) {
      // Per-chunk read watchdog: if the SSE connection stalls for 180s, fail.
      let chunk;
      let readTimer = null;
      try {
        const readPromise = reader.read();
        const readTimeout = new Promise((_, reject) => {
          readTimer = setTimeout(
            () => reject(new Error('The encoder stopped responding. Please try again.')),
            180000
          );
        });
        chunk = await Promise.race([readPromise, readTimeout]);
      } catch (e) {
        if (signal && signal.aborted) throw abortError();
        throw e;
      } finally {
        if (readTimer) clearTimeout(readTimer);
      }
      if (chunk.done) {
        finished = true;
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      // Normalize CRLF and split complete SSE frames (separated by a blank line).
      buffer = buffer.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        handleEvent(raw);
        if (outcome) break;
      }
    }
    if (!outcome) {
      // Flush a final frame that might not have a trailing blank line.
      const tail = buffer.trim();
      if (tail) handleEvent(tail);
    }
  } finally {
    cleanup();
    try {
      reader.cancel();
    } catch (_) {}
  }

  if (!outcome) throw new Error('Encoder progress stream ended before the job finished.');
  return outcome;
}

/**
 * Upload the video to the least-loaded TIKQUICK Optimize encoder and wait for
 * the encoded output. Returns { encId, encServe, encoderServer, outputUrl }.
 */
export async function optimizeVideo(file, ctx) {
  const { signal } = ctx;
  const step = (percent, detail) => ctx.onProgress && ctx.onProgress({ stage: 'optimize', percent, detail });

  step(4, 'Checking encoder servers...');
  const picked = await chooseEncoderServer(signal);
  if (!picked) {
    const err = new Error('Both encoder servers are offline right now.');
    err.code = 'ENCODERS_OFFLINE';
    throw err;
  }
  const serverKey = picked.name;
  const server = ENCODER_SERVERS[serverKey];

  step(6, `${serverKey.toUpperCase()} is free (load ${Math.round(picked.load)}%) — getting encoder token...`);
  const tok = await mintEnc(ctx, serverKey);
  const encServer = String(tok.encoder_server || server).replace(/\/+$/, '');

  step(7, 'Starting encoder job...');
  const made = await requestJson(`${encServer}/api/make?token=${encodeURIComponent(tok.token)}`, {
    method: 'POST',
    signal,
  });
  if (!made.jobid || !made.jobtoken) throw new Error('Encoder returned an unreadable job.');
  const jobQuery = `jobid=${encodeURIComponent(made.jobid)}&jobtoken=${encodeURIComponent(made.jobtoken)}`;

  // Upload 5MB chunks, numbered from 1, retrying with backoff.
  const totalChunks = Math.max(1, Math.ceil(file.size / ENC_CHUNK_BYTES));
  let sent = 0;
  for (let n = 1; n <= totalChunks; n++) {
    throwIfAborted(signal);
    const start = (n - 1) * ENC_CHUNK_BYTES;
    const end = Math.min(file.size, start + ENC_CHUNK_BYTES);
    const chunk = file.slice(start, end);
    await retry(
      async () => {
        let res;
        try {
          res = await fetch(`${encServer}/api/upload/${n}?${jobQuery}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: chunk,
            signal,
          });
        } catch (e) {
          if (isAbortError(e) || signal.aborted) throw abortError();
          throw new Error(`Upload to encoder failed: network error (chunk ${n}/${totalChunks}).`);
        }
        if (!res.ok) {
          const text = await safeText(res);
          throw apiError(`Upload chunk ${n}/${totalChunks}`, res.status, text);
        }
        await res.arrayBuffer().catch(() => {});
      },
      ENC_CHUNK_RETRIES,
      800,
      signal
    );
    sent += end - start;
    step(8 + (sent / file.size) * 52, `Uploading to encoder (${formatMb(sent)} / ${formatMb(file.size)})...`);
  }

  throwIfAborted(signal);
  step(61, 'Finishing upload...');
  const fin = await requestJson(`${encServer}/api/upload/finish?${jobQuery}`, { method: 'POST', signal });
  const sseRaw = fin && (fin.sse || fin.progress_url || fin.progressUrl);
  if (!sseRaw) throw new Error('Encoder did not return a progress stream.');
  const sseUrl = new URL(String(sseRaw), `${encServer}/`).toString();

  step(63, 'Queued on encoder...');
  const result = await waitForEncoderDone(sseUrl, signal, (ev) => {
    const { event, data } = ev;
    if (event === 'queued') {
      const pos = data.pos !== undefined && data.pos !== null ? ` · position ${data.pos}` : '';
      const eta = data.eta_seconds !== undefined && data.eta_seconds !== null ? ` · ~${data.eta_seconds}s` : '';
      step(64, `In queue${pos}${eta}`);
    } else if (event === 'setting_up_env') {
      step(68, 'Setting up encoder...');
    } else if (event === 'rendering') {
      step(70, 'Rendering video...');
    } else if (event === 'processingprogress' || event === 'processing_progress' || event === 'progress') {
      const p = Math.max(0, Math.min(100, parseFloat(data.percent) || 0));
      const percent = 64 + p * 0.23; // 64% -> 87%
      const msg = data.message || 'Encoding on server...';
      step(percent, p > 0 ? `${msg} (${Math.round(p)}%)` : msg);
    }
  });

  return {
    encId: result.encId,
    encServe: serverKey,
    encoderServer: encServer,
    outputUrl: result.outputUrl,
  };
}

// ── 2) Patch server ──────────────────────────────────────────────────────

function psBases() {
  return [PS_BASE, ...PS_BACKUP_BASES];
}

// POST /api/upload/init with a fresh OTU token. Retries once with a new token
// on auth errors (401/403/503) and fails over to backup PS domains on 5xx or
// network errors.
export async function initPatchJob(ctx, payload) {
  const bases = psBases();
  let lastErr = null;

  for (let b = 0; b < bases.length; b++) {
    const base = bases[b];
    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      throwIfAborted(ctx.signal);
      const otu = await mintOtu(ctx);
      const url = `${base}/api/upload/init?${otuQuery(otu)}`;
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ctx.signal,
        });
      } catch (e) {
        if (isAbortError(e) || (ctx.signal && ctx.signal.aborted)) throw abortError();
        lastErr = new Error(`Could not reach the patch server (${base}).`);
        break; // next base
      }
      const text = await safeText(res);
      if (res.ok) {
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch (_) {}
        if (data && data.job_id && data.job_otu) {
          return { base, job_id: String(data.job_id), job_otu: String(data.job_otu) };
        }
        lastErr = new Error('Patch server returned an unreadable response.');
        break;
      }
      lastErr = apiError('Patch init', res.status, text);
      const authFailure = res.status === 401 || res.status === 403 || res.status === 503;
      if (authFailure && authAttempt === 0) continue; // fresh token once
      // 5xx / 429 -> try the backup domain; other 4xx -> give up immediately.
      if (res.status >= 500 || res.status === 429) break;
      throw lastErr;
    }
  }
  throw lastErr || new Error('The patch server is unavailable. Please try again.');
}

// Streams the patched video from /api/upload/complete (or chunked /complete)
// into a Blob, reporting byte progress. If the request fails before any data
// arrives, error.retryable is set so the caller can fail over.
async function downloadPatchedBlob(url, ctx, onBytes) {
  const { signal } = ctx;
  const { ctrl, cleanup, didTimeout } = linkedController(signal, 30000);
  let res;
  try {
    res = await fetch(url, { method: 'GET', signal: ctrl.signal });
  } catch (e) {
    cleanup();
    if (signal && signal.aborted) throw abortError();
    if (didTimeout()) {
      const err = new Error('The patch server did not respond in time.');
      err.retryable = true;
      throw err;
    }
    const err = new Error('Network error while downloading the patched video.');
    err.retryable = true;
    throw err;
  }
  cleanup();

  if (!res.ok) {
    const text = await safeText(res);
    const err = apiError('Patch complete', res.status, text);
    err.retryable = res.status >= 500 || res.status === 429 || res.status === 503;
    throw err;
  }

  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || typeof res.body.getReader !== 'function') {
    const blob = await res.blob();
    if (onBytes) onBytes(blob.size, blob.size || total);
    return blob;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    if (signal && signal.aborted) {
      try {
        reader.cancel();
      } catch (_) {}
      throw abortError();
    }
    let part;
    try {
      part = await reader.read();
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      const err = new Error('The download was interrupted. Please try again.');
      err.retryable = received === 0;
      throw err;
    }
    if (part.done) break;
    if (part.value && part.value.length) {
      chunks.push(part.value);
      received += part.value.length;
      if (onBytes) onBytes(received, total);
    }
  }
  if (!received) throw new Error('The patch server returned an empty video.');
  return new Blob(chunks, { type: 'video/mp4' });
}

/**
 * Ask the patch server to pull the encoded file (enc_id) from the encoder and
 * stream it back patched with the Orion method.
 */
export async function patchEncoded(enc, ctx) {
  const step = (percent, detail) => ctx.onProgress && ctx.onProgress({ stage: 'patch', percent, detail });
  let lastErr = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfAborted(ctx.signal);
    step(88, 'Requesting Orion cloud patch...');
    const job = await initPatchJob(ctx, {
      filename: `${enc.encId}.mp4`,
      total_size: 1,
      total_chunks: 1,
    });
    const params = new URLSearchParams({
      job_id: job.job_id,
      job_otu: job.job_otu,
      enc_id: enc.encId,
    });
    if (enc.encServe === 'vapi2') params.set('enc_serve', 'vapi2');

    step(90, 'Downloading patched video...');
    try {
      return await downloadPatchedBlob(`${job.base}/api/upload/complete?${params.toString()}`, ctx, (received, total) => {
        const frac = total ? Math.min(1, received / total) : 0;
        step(90 + frac * 4.5, `Downloading patched video (${formatMb(received)}${total ? ' / ' + formatMb(total) : ''})...`);
      });
    } catch (e) {
      if (isAbortError(e) || (ctx.signal && ctx.signal.aborted)) throw abortError();
      lastErr = e;
      if (!e.retryable) throw e;
      step(88, 'Retrying patch download...');
    }
  }
  throw lastErr || new Error('Could not download the patched video.');
}

/**
 * Fallback when the Optimize encoders are offline: upload the video in 20MB
 * chunks (2 in flight, retry + backoff) and stream the patched result back.
 */
export async function patchDirect(file, ctx) {
  const { signal } = ctx;
  const step = (percent, detail) => ctx.onProgress && ctx.onProgress({ stage: 'patch', percent, detail });

  step(6, 'Uploading for Orion patch...');
  const filename = (file.name || 'video.mp4').replace(/[^\w.\- ]+/g, '_');
  const totalChunks = Math.max(1, Math.ceil(file.size / PS_CHUNK_BYTES));
  const job = await initPatchJob(ctx, {
    filename,
    total_size: file.size,
    total_chunks: totalChunks,
  });

  let sent = 0;
  let nextChunk = 0;
  const worker = async () => {
    for (;;) {
      const index = nextChunk++;
      if (index >= totalChunks) return;
      throwIfAborted(signal);
      const start = index * PS_CHUNK_BYTES;
      const end = Math.min(file.size, start + PS_CHUNK_BYTES);
      const chunk = file.slice(start, end);
      await retry(
        async () => {
          let res;
          try {
            res = await fetch(
              `${job.base}/api/upload/chunk?job_id=${encodeURIComponent(job.job_id)}&job_otu=${encodeURIComponent(job.job_otu)}&chunk_index=${index}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: chunk,
                signal,
              }
            );
          } catch (e) {
            if (isAbortError(e) || signal.aborted) throw abortError();
            throw new Error(`Upload failed: network error (chunk ${index + 1}/${totalChunks}).`);
          }
          if (!res.ok) {
            const text = await safeText(res);
            throw apiError(`Upload chunk ${index + 1}/${totalChunks}`, res.status, text);
          }
          await res.arrayBuffer().catch(() => {});
        },
        PS_CHUNK_RETRIES,
        600,
        signal
      );
      sent += end - start;
      step(8 + (sent / file.size) * 76, `Uploading for patch (${formatMb(sent)} / ${formatMb(file.size)})...`);
    }
  };
  const workerCount = Math.min(PS_CHUNK_CONCURRENCY, totalChunks);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  throwIfAborted(signal);
  step(88, 'Patching on Orion server...');
  const completeUrl = `${job.base}/api/upload/complete?job_id=${encodeURIComponent(job.job_id)}&job_otu=${encodeURIComponent(job.job_otu)}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await downloadPatchedBlob(completeUrl, ctx, (received, total) => {
        step(88 + (total ? Math.min(1, received / total) * 6 : 0), `Downloading patched video (${formatMb(received)})...`);
      });
    } catch (e) {
      if (isAbortError(e) || (signal && signal.aborted)) throw abortError();
      lastErr = e;
      if (!e.retryable) throw e;
      await sleep(800, signal);
    }
  }
  throw lastErr || new Error('Could not download the patched video.');
}
