import { MAX_OPTIMIZE_BYTES, DIRECT_MAX_BYTES } from './config.js';
import { optimizeVideo, patchEncoded, patchDirect } from './tikquick.js';
import { rebrandBlob } from './rebrand.js';
import { isAbortError } from './supabase.js';

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function validateVideoFile(file) {
  if (!file) return 'Please choose a video first.';
  if (!file.size) return 'That file looks empty. Please pick another video.';
  const isVideo =
    (file.type && file.type.startsWith('video/')) ||
    /\.(mp4|mov|m4v|qt|3gp)$/i.test(String(file.name || ''));
  if (!isVideo) return 'Please choose a video from Photos.';
  if (file.size > MAX_OPTIMIZE_BYTES) {
    return `That video is ${formatBytes(file.size)}. The maximum supported size is ${formatBytes(MAX_OPTIMIZE_BYTES)}.`;
  }
  return null;
}

export function outputFilename(originalName) {
  const base =
    String(originalName || 'video')
      .replace(/\.[^.]+$/, '')
      .replace(/[^\w\-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'video';
  return `JejeMethod_${base}.mp4`;
}

/**
 * Full server-side JejeMethod run.
 *
 *   1. Optimize encoder (TIKQUICK)   — encodes the video in the cloud
 *   2. Orion patch server            — patches the encoded file (enc_id)
 *   3. Local rebrand pass (browser)  — rewrites vendor tag to JejeMethod
 *
 * Falls back to the direct chunked Orion patch when the encoders are offline
 * or the encoder job fails, as long as the file fits the direct limit.
 *
 * @param {File|Blob} file
 * @param {{ username:string, hwid:string, tz:string, session:string, signal?:AbortSignal,
 *           onProgress?:(p:{stage:string, percent:number, detail:string})=>void }} opts
 */
export async function runJejeMethod(file, opts) {
  const { username, hwid, tz, session, signal, onProgress } = opts || {};
  const invalid = validateVideoFile(file);
  if (invalid) throw new Error(invalid);
  if (!username || !hwid) throw new Error('Please log in with Discord first.');
  if (!session) throw new Error('Please log in with Discord again.');

  const ctx = { username, hwid, tz, session, signal, onProgress };
  const report = (stage, percent, detail) => {
    if (onProgress) {
      onProgress({ stage, percent: Math.max(0, Math.min(100, percent)), detail: String(detail || '') });
    }
  };

  let route = 'optimize';
  let patchedBlob = null;

  const runDirectFallback = async (reason) => {
    route = 'direct';
    report('patch', 5, reason || 'Encoder unavailable — using direct Orion patch...');
    patchedBlob = await patchDirect(file, ctx);
  };

  report('optimize', 2, 'Preparing your video...');

  // ── Step 1 + 2: Optimize encoder -> Orion patch (enc_id) ──────────────
  let enc = null;
  try {
    enc = await optimizeVideo(file, ctx);
  } catch (e) {
    if (isAbortError(e) || (signal && signal.aborted)) throw e;
    if (e.isService) throw e; // credits / login / API key / usage limit
    if (file.size > DIRECT_MAX_BYTES) {
      throw new Error(
        `The cloud encoder is unavailable right now (${e.message}) and this video is too large for the direct patch route ` +
          `(${formatBytes(file.size)} > ${formatBytes(DIRECT_MAX_BYTES)}). Please try again in a few minutes.`
      );
    }
    await runDirectFallback('Encoder unavailable — switching to direct Orion patch...');
  }

  if (enc) {
    try {
      report('patch', 88, 'Requesting Orion cloud patch...');
      patchedBlob = await patchEncoded(enc, ctx);
    } catch (e) {
      if (isAbortError(e) || (signal && signal.aborted)) throw e;
      const transient = e.retryable || !e.status || e.status >= 500 || e.status === 429;
      if (e.isService || !transient || file.size > DIRECT_MAX_BYTES) throw e;
      await runDirectFallback('Patch server had trouble — switching to direct Orion patch...');
    }
  }

  if (!patchedBlob || !patchedBlob.size) throw new Error('The patched video came back empty. Please try again.');

  // ── Step 3: Rebrand vendor metadata to JejeMethod ─────────────────────
  report('rebrand', 94, 'Rebranding metadata to JejeMethod...');
  const rebranded = await rebrandBlob(patchedBlob, (frac) => {
    report('rebrand', 94 + Math.max(0, Math.min(1, frac)) * 5, 'Rebranding metadata to JejeMethod...');
  });

  report('done', 100, 'Done!');

  return {
    blob: rebranded.blob,
    changed: rebranded.changed,
    route,
    filename: outputFilename(file.name),
    size: rebranded.blob.size,
    method: 'Orion',
  };
}
