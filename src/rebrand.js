// Browser port of the desktop app's brandPatcher.js.
// Rewrites third-party vendor branding inside MP4 metadata (moov/udta/meta)
// to the JejeMethod signature. Same-length in-place edits only, so every box
// size and stco/co64 offset stays valid. The video/audio payload is untouched.
//
// The patched video comes from byte.tikqcapi.site, whose server stamps a
// vendor tag such as "TikQuick Quality Method - https://tikquick.online/ - v25 - Orion".
// Method checkers read that tag, so this pass makes the finished file report
// JejeMethod instead.

export const BRAND = 'JejeMethod';
export const DOMAIN = 'jejemethod.io';

const VENDOR_TOKENS = [
  /tikquick/i,
  /tikqcapi/i,
  /tikqc/i,
  /oliver[\s-]*app/i,
  /oliver-app\.online/i,
  /olivermethod/i,
];

const LOOKS_LIKE_METHOD = /(quality|method|encoder|https?:\/\/|v\d+)/i;

const PRINTABLE_MIN = 0x20;
const PRINTABLE_MAX = 0x7e;
const MAX_METADATA_BOX_BYTES = 64 * 1024 * 1024;

function isPrintable(b) {
  return b >= PRINTABLE_MIN && b <= PRINTABLE_MAX;
}

function latin1Decode(buf) {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  }
  return out;
}

// Expand a match position to the full printable run around it (the tag value).
function valueRange(buf, pos) {
  let start = pos;
  while (start > 0 && isPrintable(buf[start - 1])) start -= 1;
  let end = pos;
  while (end < buf.length && isPrintable(buf[end])) end += 1;
  return { start, end };
}

function extractMeta(value) {
  const verMatch = value.match(/\bv(\d+(?:\.\d+)*)\b/i);
  const methodMatch = value.match(/[-–]\s*([A-Z][A-Za-z0-9]{1,15})\s*$/);
  return {
    version: verMatch ? `v${verMatch[1]}` : null,
    method: methodMatch ? methodMatch[1] : null,
  };
}

// Longest -> shortest. First candidate that fits the original byte length wins;
// the result is space-padded, which is legal inside an ilst ©too value.
export function buildSignature(length, meta) {
  const ver = meta.version ? ` - ${meta.version}` : '';
  const method =
    meta.method && meta.method.toLowerCase() !== 'method' ? ` - ${meta.method}` : '';
  const candidates = [
    `${BRAND} Quality Method - https://${DOMAIN}/${ver}${method}`,
    `${BRAND} Quality Method - https://${DOMAIN}/${ver}`,
    `${BRAND} Quality Method - https://${DOMAIN}/`,
    `${BRAND} Quality Method - ${DOMAIN}`,
    `${BRAND} Quality Method`,
    `${BRAND}`,
  ];
  for (const c of candidates) {
    if (c.length <= length) return c.padEnd(length, ' ');
  }
  return null;
}

// Rewrite patchable values inside a single metadata box body (Uint8Array).
// Mutates the buffer and returns the number of rewrites.
export function sanitizeBuffer(buf) {
  const ranges = [];
  const text = latin1Decode(buf);
  for (const token of VENDOR_TOKENS) {
    const re = new RegExp(token.source, 'gi');
    let m;
    while ((m = re.exec(text))) {
      const range = valueRange(buf, m.index);
      const value = text.slice(range.start, range.end);
      if (!LOOKS_LIKE_METHOD.test(value)) continue;
      if (ranges.some((r) => range.start < r.end && range.end > r.start)) continue;
      ranges.push(range);
    }
  }
  if (!ranges.length) return 0;

  ranges.sort((a, b) => b.start - a.start); // patch from the end backwards
  let changed = 0;
  for (const range of ranges) {
    const original = text.slice(range.start, range.end);
    const replacement = buildSignature(range.end - range.start, extractMeta(original));
    if (!replacement || replacement === original) continue;
    for (let i = 0; i < replacement.length; i++) {
      buf[range.start + i] = replacement.charCodeAt(i) & 0x7f;
    }
    changed += 1;
  }
  return changed;
}

async function readBytes(blob, start, end) {
  const ab = await blob.slice(start, end).arrayBuffer();
  if (ab.byteLength !== end - start) throw new Error('Unexpected end of video file.');
  return new Uint8Array(ab);
}

/**
 * Rebrand a finished MP4/MOV Blob. Only metadata boxes are read and patched;
 * media payload boxes are kept as zero-copy Blob slices.
 *
 * @param {Blob} blob
 * @param {(fraction:number)=>void} [onProgress]
 * @returns {Promise<{blob: Blob, changed: number, boxes: number}>}
 */
export async function rebrandBlob(blob, onProgress) {
  const fileSize = blob.size;
  const parts = [];
  let offset = 0;
  let changed = 0;
  let boxCount = 0;

  while (offset + 8 <= fileSize && boxCount < 4096) {
    const headAvail = Math.min(16, fileSize - offset);
    const head = await readBytes(blob, offset, offset + headAvail);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);

    let size = dv.getUint32(0);
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    let headerLen = 8;

    if (size === 1) {
      if (headAvail < 16) break;
      const big = dv.getBigUint64(8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(big);
      headerLen = 16;
    } else if (size === 0) {
      size = fileSize - offset;
    }

    if (!Number.isSafeInteger(size) || size < headerLen || offset + size > fileSize) break;

    const isMetadataBox = type === 'moov' || type === 'udta' || type === 'meta';
    const bodyLen = size - headerLen;
    if (isMetadataBox && bodyLen > 0 && bodyLen <= MAX_METADATA_BOX_BYTES) {
      const body = await readBytes(blob, offset + headerLen, offset + size);
      const n = sanitizeBuffer(body);
      if (n > 0) {
        parts.push(blob.slice(offset, offset + headerLen));
        parts.push(body);
        changed += n;
      } else {
        parts.push(blob.slice(offset, offset + size));
      }
    } else {
      parts.push(blob.slice(offset, offset + size));
    }

    offset += size;
    boxCount += 1;
    if (onProgress) onProgress(fileSize ? Math.min(0.99, offset / fileSize) : 0);
  }

  if (offset < fileSize) parts.push(blob.slice(offset));

  if (changed === 0) {
    if (onProgress) onProgress(1);
    return { blob, changed: 0, boxes: boxCount };
  }

  const out = new Blob(parts, { type: 'video/mp4' });
  if (onProgress) onProgress(1);
  return { blob: out, changed, boxes: boxCount };
}
