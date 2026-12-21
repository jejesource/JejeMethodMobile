import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { isNative } from './native.js';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the video data.'));
    reader.onload = () => {
      const s = String(reader.result || '');
      const comma = s.indexOf(',');
      resolve(comma >= 0 ? s.slice(comma + 1) : s);
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * Hands the finished video to the user.
 *  - IPA (Capacitor): writes to cache, opens the iOS share sheet ("Save Video" -> Photos).
 *  - PWA on iPhone: Web Share API with a File -> share sheet -> "Save Video" to Photos.
 *  - Fallback: browser download.
 *
 * @returns {Promise<{ method: 'shared'|'native-shared'|'downloaded'|'cancelled' }>}
 */
export async function saveResult(blob, filename) {
  const name = filename || 'JejeMethod_video.mp4';

  if (isNative()) {
    try {
      const base64 = await blobToBase64(blob);
      const written = await Filesystem.writeFile({
        path: name,
        data: base64,
        directory: Directory.Cache,
        recursive: true,
      });
      await Share.share({
        title: name,
        text: 'Save your JejeMethod video to Photos',
        files: [written.uri],
        dialogTitle: 'Save JejeMethod video',
      });
      return { method: 'native-shared' };
    } catch (e) {
      const msg = String((e && e.message) || e || '');
      if (/cancel/i.test(msg)) return { method: 'cancelled' };
      throw new Error('Could not open the share sheet: ' + msg);
    }
  }

  // Web / PWA
  try {
    const file = new File([blob], name, { type: 'video/mp4' });
    if (
      typeof navigator !== 'undefined' &&
      navigator.share &&
      navigator.canShare &&
      navigator.canShare({ files: [file] })
    ) {
      await navigator.share({ files: [file], title: name });
      return { method: 'shared' };
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return { method: 'cancelled' };
    // fall through to download
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return { method: 'downloaded' };
}
