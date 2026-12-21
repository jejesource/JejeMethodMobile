// Unit + end-to-end tests for the JejeMethod Mobile processing pipeline.
// All network calls are mocked — no Supabase / TIKQUICK account is touched.
//
// Run with: npm test   (from jejemethod-mobile/)

import test from 'node:test';
import assert from 'node:assert/strict';

import { rebrandBlob, sanitizeBuffer, buildSignature, BRAND, DOMAIN } from '../src/rebrand.js';
import { runJejeMethod, validateVideoFile, outputFilename, formatBytes } from '../src/pipeline.js';
import { chooseEncoderServer, initPatchJob } from '../src/tikquick.js';
import { MAX_OPTIMIZE_BYTES } from '../src/config.js';

// ── Fixtures ─────────────────────────────────────────────────────────────

const VENDOR_TAG = 'TikQuick Quality Method - https://tikquick.online/ - v25 - Orion';
const ENC_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ENC_URL = `https://vapi.tikqcapi.site/output/${ENC_UUID}.mp4`;
const PAYLOAD = Uint8Array.from({ length: 4096 }, (_, i) => i % 251);

function box(type, body) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'latin1');
  return Buffer.concat([header, body]);
}

function vendorMp4(tag = VENDOR_TAG) {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isommp42', 'latin1'));
  const ilst = box('ilst', Buffer.concat([Buffer.alloc(4), Buffer.from(tag, 'latin1'), Buffer.alloc(4)]));
  const moov = box('moov', box('udta', box('meta', ilst)));
  const mdat = box('mdat', Buffer.from(PAYLOAD));
  return Buffer.concat([ftyp, moov, mdat]);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sseResponse(text) {
  const bytes = new TextEncoder().encode(text);
  const mid = Math.floor(bytes.length / 2);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, mid));
      controller.enqueue(bytes.slice(mid));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = String(init.method || 'GET').toUpperCase();
    const call = { url, method };
    calls.push(call);
    const result = await handler({ url, method, init });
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

function makeCtx(extra = {}) {
  const progress = [];
  return {
    progress,
    ctx: {
      username: 'tester',
      hwid: 'phone-test-id',
      tz: 'UTC',
      session: 'session-token-1',
      signal: new AbortController().signal,
      onProgress: (p) => progress.push(p),
      ...extra,
    },
  };
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

// ── Session requirement ──────────────────────────────────────────────────

test('runJejeMethod refuses to start without a signed login session', async () => {
  const file = new File([new Uint8Array(1024)], 'nosession.mp4', { type: 'video/mp4' });
  let called = false;
  await withFetch(
    async () => {
      called = true;
      return { body: {} };
    },
    async () => {
      await assert.rejects(() => runJejeMethod(file, makeCtx({ session: '' }).ctx), /log in/i);
    },
  );
  assert.equal(called, false);
});

// ── Rebrand / metadata patcher ───────────────────────────────────────────

test('buildSignature fits within the original byte length and pads with spaces', () => {
  const sig = buildSignature(64, { version: 'v25', method: 'Orion' });
  assert.equal(sig.length, 64);
  assert.ok(sig.startsWith(`${BRAND} Quality Method - https://${DOMAIN}/`));
  assert.ok(sig.includes('v25'));
  assert.equal(buildSignature(3, { version: 'v25' }), null);
  const minimal = buildSignature(12, {});
  assert.equal(minimal.length, 12);
  assert.equal(minimal.startsWith(BRAND), true);
});

test('sanitizeBuffer rewrites vendor tags in place and ignores normal titles', () => {
  const vendor = Buffer.from(`\x00\x01${VENDOR_TAG}\x00\x02`, 'latin1');
  const before = vendor.length;
  const changed = sanitizeBuffer(vendor);
  assert.equal(changed, 1);
  assert.equal(vendor.length, before);
  const out = vendor.toString('latin1');
  assert.ok(out.includes(BRAND));
  assert.ok(out.includes(`https://${DOMAIN}/`));
  assert.ok(!/tikquick/i.test(out));
  assert.equal(out.charCodeAt(0), 0);
  assert.equal(out.charCodeAt(1), 1);
  assert.equal(out.charCodeAt(out.length - 2), 0);
  assert.equal(out.charCodeAt(out.length - 1), 2);

  const title = Buffer.from('\x00My holiday video\x00', 'latin1');
  assert.equal(sanitizeBuffer(title), 0);
  assert.equal(title.toString('latin1'), '\x00My holiday video\x00');
});

test('sanitizeBuffer tracks multiple tags without overlapping patches', () => {
  const second = 'TikQuick Quality Method - https://tikquick.online/ - v26 - Orion';
  const buf = Buffer.from(`\x00${VENDOR_TAG}\x00${second}\x00`, 'latin1');
  assert.equal(sanitizeBuffer(buf), 2);
  const out = buf.toString('latin1');
  assert.equal((out.match(/JejeMethod/g) || []).length, 2);
  assert.ok(!/tikquick/i.test(out));
});

test('rebrandBlob patches only metadata boxes and preserves media payload', async () => {
  const input = vendorMp4();
  const blob = new Blob([input], { type: 'video/mp4' });
  const progress = [];
  const result = await rebrandBlob(blob, (f) => progress.push(f));

  assert.equal(result.changed, 1);
  assert.equal(result.boxes, 3);
  assert.equal(result.blob.size, input.length);
  assert.equal(progress.at(-1), 1);

  const outBuf = Buffer.from(await result.blob.arrayBuffer());
  const text = outBuf.toString('latin1');
  assert.ok(text.includes(`${BRAND} Quality Method - https://${DOMAIN}/`));
  assert.ok(!/tikquick/i.test(text));

  // The mdat box at the tail must be byte-identical.
  const mdatStart = input.length - PAYLOAD.length;
  assert.deepEqual(outBuf.subarray(mdatStart), Buffer.from(input.subarray(mdatStart)));
});

test('rebrandBlob leaves files without vendor tags untouched', async () => {
  const input = vendorMp4('Just a regular title');
  const blob = new Blob([input], { type: 'video/mp4' });
  const result = await rebrandBlob(blob);
  assert.equal(result.changed, 0);
  assert.equal(result.blob, blob);
});

// ── Validation helpers ───────────────────────────────────────────────────

test('validateVideoFile accepts videos and rejects non-video / oversized / empty files', () => {
  assert.equal(typeof validateVideoFile(null), 'string');
  const ok = new File([new Uint8Array(1024)], 'clip.mov', { type: 'video/quicktime' });
  assert.equal(validateVideoFile(ok), null);
  const named = new File([new Uint8Array(1024)], 'clip.MP4', { type: '' });
  assert.equal(validateVideoFile(named), null);

  const text = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  assert.match(validateVideoFile(text), /video/i);

  const empty = new File([], 'empty.mp4', { type: 'video/mp4' });
  assert.match(validateVideoFile(empty), /empty/i);

  const huge = { name: 'huge.mp4', type: 'video/mp4', size: MAX_OPTIMIZE_BYTES + 1 };
  assert.match(validateVideoFile(huge), /maximum supported size/i);
});

test('outputFilename produces a safe JejeMethod_*.mp4 name', () => {
  assert.equal(outputFilename('clip-1.mov'), 'JejeMethod_clip-1.mp4');
  assert.equal(outputFilename('My Video (final).MP4'), 'JejeMethod_My_Video_final.mp4');
  assert.equal(outputFilename(''), 'JejeMethod_video.mp4');
  assert.equal(outputFilename('....'), 'JejeMethod_video.mp4');
  assert.ok(outputFilename('x'.repeat(100) + '.mp4').length < 70);
});

test('formatBytes formats B / KB / MB / GB', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024 * 1024), '2.50 GB');
});

// ── Full server-side pipeline (Optimize -> Orion patch -> rebrand) ───────

test('runJejeMethod: cloud encode + Orion patch + rebrand (optimize route)', async () => {
  const patched = vendorMp4();
  const sseBody = [
    'event: queued',
    'data: {"event":"queued","pos":2,"eta_seconds":8}',
    '',
    'event: setting_up_env',
    'data: {"event":"setting_up_env"}',
    '',
    'event: rendering',
    'data: {"event":"rendering"}',
    '',
    'event: processingProgress',
    'data: {"event":"processingProgress","percent":55,"message":"Encoding on server"}',
    '',
    'event: done',
    `data: {"event":"done","output_url_base64":"${b64(ENC_URL)}","enc_id":"${ENC_UUID}"}`,
    '',
    '',
  ].join('\n');

  const log = [];
  const file = new File([new Uint8Array(3000)], 'clip-1.mov', { type: 'video/quicktime' });
  const { ctx, progress } = makeCtx();

  await withFetch(
    async ({ url, method, init }) => {
      // Encoder server load probes
      if (url === 'https://vapi.tikqcapi.site/loadz') return { body: { load: '22.5' } };
      if (url === 'https://vapi2.tikqcapi.site/loadz') return { body: { load: '80' } };

      // Supabase Edge Function token mints
      if (url.endsWith('/functions/v1/tikquick') && method === 'POST') {
        const body = JSON.parse(init.body);
        log.push(`edge:${body.action}`);
        assert.equal(body.username, 'tester');
        assert.equal(body.hwid, 'phone-test-id');
        assert.equal(body.tz, 'UTC');
        assert.equal(body.session, 'session-token-1');
        assert.equal(JSON.stringify(body).includes('TIKQUICK_API_KEY'), false);
        if (body.action === 'genenc') {
          return { body: { token: 'enc-token-1', encoder_server: 'https://vapi.tikqcapi.site' } };
        }
        if (body.action === 'genotu') return { body: { token: 'otu-token-1', user_id: 'user-1' } };
        return { status: 400, body: { error: 'unexpected action' } };
      }

      // Optimize encoder
      if (url === 'https://vapi.tikqcapi.site/api/make?token=enc-token-1' && method === 'POST') {
        return { body: { jobid: 'enc-job-1', jobtoken: 'enc-job-token-1' } };
      }
      if (url.startsWith('https://vapi.tikqcapi.site/api/upload/1?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('jobid'), 'enc-job-1');
        assert.equal(q.get('jobtoken'), 'enc-job-token-1');
        assert.equal(init.headers['Content-Type'], 'application/octet-stream');
        return { body: { ok: true } };
      }
      if (url.startsWith('https://vapi.tikqcapi.site/api/upload/finish?')) {
        return { body: { status: 'ok', sse: '/api/sse/enc-job-1' } };
      }
      if (url === 'https://vapi.tikqcapi.site/api/sse/enc-job-1') {
        return sseResponse(sseBody);
      }

      // Patch server
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/init?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('auth_userid'), 'user-1');
        assert.equal(q.get('auth_token'), 'otu-token-1');
        assert.equal(q.get('selectmethod'), 'orion');
        assert.deepEqual(JSON.parse(init.body), {
          filename: `${ENC_UUID}.mp4`,
          total_size: 1,
          total_chunks: 1,
        });
        return { body: { job_id: 'patch-job-1', job_otu: 'patch-otu-1' } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/complete?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('job_id'), 'patch-job-1');
        assert.equal(q.get('job_otu'), 'patch-otu-1');
        assert.equal(q.get('enc_id'), ENC_UUID);
        assert.equal(q.get('enc_serve'), null);
        return new Response(patched, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(patched.length) },
        });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    },
    async (calls) => {
      const result = await runJejeMethod(file, ctx);

      assert.equal(result.method, 'Orion');
      assert.equal(result.route, 'optimize');
      assert.equal(result.filename, 'JejeMethod_clip-1.mp4');
      assert.equal(result.changed, 1);
      assert.equal(result.size, patched.length);

      const outBuf = Buffer.from(await result.blob.arrayBuffer());
      const text = outBuf.toString('latin1');
      assert.ok(text.includes(`${BRAND} Quality Method - https://${DOMAIN}/`));
      assert.ok(!/tikquick/i.test(text));
      // Apart from the load probe, no request went to the vapi2 encoder or a
      // backup patch domain.
      const workCalls = calls.filter((c) => !c.url.endsWith('/loadz'));
      assert.ok(workCalls.every((c) => !c.url.includes('vapi2.tikqcapi.site')));
      assert.ok(calls.every((c) => !c.url.includes('ps.tikquick.online')));
    }
  );

  assert.deepEqual(log, ['edge:genenc', 'edge:genotu']);
  assert.equal(progress.at(-1).stage, 'done');
  assert.equal(progress.at(-1).percent, 100);
  const stages = progress.map((p) => p.stage);
  assert.ok(stages.indexOf('optimize') < stages.indexOf('patch'));
  assert.ok(stages.indexOf('patch') < stages.indexOf('rebrand'));
  assert.ok(progress.some((p) => p.detail.includes('X is free') || /free/i.test(p.detail)));
  assert.ok(progress.some((p) => /Encoding on server \(55%\)/.test(p.detail)));
});

test('runJejeMethod: picks vapi2 and marks enc_serve=vapi2 when it is less loaded', async () => {
  const sseBody = `event: done\ndata: {"event":"done","output_url_base64":"${b64(ENC_URL)}"}\n\n`;
  const file = new File([new Uint8Array(2048)], 'v2.mp4', { type: 'video/mp4' });
  const { ctx } = makeCtx();
  let encBody = null;
  let completeUrl = '';

  await withFetch(
    async ({ url, init }) => {
      if (url === 'https://vapi.tikqcapi.site/loadz') return { body: { load: '97' } };
      if (url === 'https://vapi2.tikqcapi.site/loadz') return { body: { load: '3' } };
      if (url.endsWith('/functions/v1/tikquick')) {
        const body = JSON.parse(init.body);
        assert.equal(body.session, 'session-token-1');
        if (body.action === 'genenc') {
          encBody = body;
          return { body: { token: 'enc2', encoder_server: 'https://vapi2.tikqcapi.site' } };
        }
        return { body: { token: 'otu2', user_id: 'user-2' } };
      }
      if (url === 'https://vapi2.tikqcapi.site/api/make?token=enc2') {
        return { body: { jobid: 'j2', jobtoken: 't2' } };
      }
      if (url.startsWith('https://vapi2.tikqcapi.site/api/upload/1?')) return { body: {} };
      if (url.startsWith('https://vapi2.tikqcapi.site/api/upload/finish?')) {
        return { body: { sse: '/api/sse/j2' } };
      }
      if (url === 'https://vapi2.tikqcapi.site/api/sse/j2') return sseResponse(sseBody);
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/init?')) {
        return { body: { job_id: 'pj2', job_otu: 'po2' } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/complete?')) {
        completeUrl = url;
        return new Response(vendorMp4(), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    async () => {
      const result = await runJejeMethod(file, ctx);
      assert.equal(result.route, 'optimize');
    }
  );

  assert.equal(encBody.encoderserver, 'vapi2');
  assert.equal(encBody.action, 'genenc');
  assert.equal(new URL(completeUrl).searchParams.get('enc_serve'), 'vapi2');
});

// ── Direct patch fallback ────────────────────────────────────────────────

test('runJejeMethod: falls back to direct Orion chunked patch when encoders are offline', async () => {
  const patched = vendorMp4();
  const file = new File([new Uint8Array(5000)], 'fallback.mp4', { type: 'video/mp4' });
  const { ctx, progress } = makeCtx();
  const seen = [];

  await withFetch(
    async ({ url, init }) => {
      if (url.endsWith('/loadz')) return { throw: new TypeError('fetch failed') };
      if (url.endsWith('/functions/v1/tikquick')) {
        const body = JSON.parse(init.body);
        assert.equal(body.action, 'genotu');
        assert.equal(body.session, 'session-token-1');
        return { body: { token: 'otu-direct', user_id: 'user-d' } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/init?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('selectmethod'), 'orion');
        const payload = JSON.parse(init.body);
        assert.equal(payload.filename, 'fallback.mp4');
        assert.equal(payload.total_size, 5000);
        assert.equal(payload.total_chunks, 1);
        seen.push('init');
        return { body: { job_id: 'direct-job', job_otu: 'direct-otu' } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/chunk?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('job_id'), 'direct-job');
        assert.equal(q.get('job_otu'), 'direct-otu');
        assert.equal(q.get('chunk_index'), '0');
        seen.push('chunk');
        return { body: { ok: true } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/complete?')) {
        assert.ok(!url.includes('enc_id='));
        seen.push('complete');
        return new Response(patched, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(patched.length) },
        });
      }
      // No encoder calls should happen in the direct route.
      throw new Error(`Unexpected request: ${url}`);
    },
    async () => {
      const result = await runJejeMethod(file, ctx);
      assert.equal(result.route, 'direct');
      assert.equal(result.changed, 1);
      const out = Buffer.from(await result.blob.arrayBuffer()).toString('latin1');
      assert.ok(out.includes(`${BRAND} Quality Method - https://${DOMAIN}/`));
      assert.ok(!/tikquick/i.test(out));
    }
  );

  assert.deepEqual(seen, ['init', 'chunk', 'complete']);
  assert.ok(progress.some((p) => p.stage === 'patch'));
  assert.equal(progress.at(-1).stage, 'done');
});

// ── Patch server helpers ─────────────────────────────────────────────────

test('chooseEncoderServer returns the least loaded server or null when both are down', async () => {
  await withFetch(
    async ({ url }) => {
      if (url.includes('vapi2.') ) return { body: { load: '12' } };
      if (url.includes('vapi.tikqcapi')) return { body: { load: '95' } };
      return { status: 404, body: {} };
    },
    async () => {
      const picked = await chooseEncoderServer(new AbortController().signal);
      assert.deepEqual(picked, { name: 'vapi2', load: 12 });
    }
  );

  await withFetch(
    async () => ({ throw: new TypeError('offline') }),
    async () => {
      const picked = await chooseEncoderServer(new AbortController().signal);
      assert.equal(picked, null);
    }
  );
});

test('initPatchJob fails over to a backup patch domain and mints a fresh token', async () => {
  const { ctx } = makeCtx();
  const minted = [];
  const initBases = [];

  await withFetch(
    async ({ url, init }) => {
      if (url.endsWith('/functions/v1/tikquick')) {
        const body = JSON.parse(init.body);
        assert.equal(body.session, 'session-token-1');
        const n = minted.length + 1;
        minted.push(body.action);
        return { body: { token: `otu-${n}`, user_id: 'user-x' } };
      }
      if (url.startsWith('https://byte.tikqcapi.site/api/upload/init?')) {
        initBases.push('primary');
        return { status: 500, body: { error: 'patch node overloaded' } };
      }
      if (url.startsWith('https://ps.tikquick.online/api/upload/init?')) {
        initBases.push('backup');
        return { body: { job_id: 'backup-job', job_otu: 'backup-otu' } };
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    async () => {
      const job = await initPatchJob(ctx, { filename: 'x.mp4', total_size: 10, total_chunks: 1 });
      assert.deepEqual(job, {
        base: 'https://ps.tikquick.online',
        job_id: 'backup-job',
        job_otu: 'backup-otu',
      });
    }
  );

  assert.deepEqual(initBases, ['primary', 'backup']);
  assert.deepEqual(minted, ['genotu', 'genotu']);
});
