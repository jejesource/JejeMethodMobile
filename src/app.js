import { PLANS_URL, SUPPORT_URL, APP_VERSION } from './config.js';
import * as auth from './auth.js';
import { isAbortError } from './supabase.js';
import { runJejeMethod, validateVideoFile, formatBytes } from './pipeline.js';
import { saveResult } from './share.js';
import { isNative } from './native.js';

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  credits: null,
  file: null,
  previewUrl: null,
  result: null,
  busy: false,
  controller: null,
  loggingIn: false,
  stageOrder: ['optimize', 'patch', 'rebrand'],
  activeStage: '',
};

let toastTimer = null;
let lastCreditRefreshAt = 0;

// ── Small UI helpers ─────────────────────────────────────────────────────

function showToast(message, kind) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.className = `toast${kind ? ' ' + kind : ''}`;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3600);
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function showAuthError(message) {
  const el = $('authError');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
  } else {
    el.textContent = message;
    el.hidden = false;
  }
}

function setPickError(message) {
  const el = $('pickError');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
  } else {
    el.textContent = message;
    el.hidden = false;
  }
}

function setLoginBusy(busy) {
  const btn = $('btnLogin');
  const txt = $('btnLoginText');
  if (btn) btn.disabled = !!busy;
  if (txt) txt.textContent = busy ? 'Connecting to Discord…' : 'Continue with Discord';
}

function displayName(user) {
  if (!user) return 'there';
  const d = user.discord || {};
  return d.global_name || d.username || user.username || 'there';
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function formatReset(resetAt) {
  if (!resetAt) return 'Resets every Monday 06:00';
  const d = new Date(resetAt);
  if (Number.isNaN(d.getTime())) return 'Resets every Monday 06:00';
  try {
    return `Resets ${d.toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })}`;
  } catch (_) {
    return `Resets ${d.toLocaleString()}`;
  }
}

function hideScreens() {
  for (const id of ['screen-pick', 'screen-progress', 'screen-result']) {
    const el = $(id);
    if (el) el.hidden = true;
  }
}

function showScreen(id) {
  hideScreens();
  const el = $(id);
  if (el) el.hidden = false;
}

function showAuth(error) {
  const app = $('app');
  if (app) app.hidden = false;
  $('shell').hidden = true;
  $('screen-auth').hidden = false;
  showAuthError(error || '');
  closeSheet();
  hideModal();
}

function showPickScreen() {
  hideScreens();
  $('screen-pick').hidden = false;
  $('shell').hidden = false;
  $('screen-auth').hidden = true;
  syncFileUI();
  updateRunButton();
}

// ── Account / credits UI ─────────────────────────────────────────────────

function updateAccountUI() {
  const user = state.user || auth.getStoredUser();
  const d = (user && user.discord) || {};
  const name = d.global_name || d.username || (user && user.username) || 'JejeMethod user';
  const handle = d.username ? `@${d.username}` : user && user.username ? user.username : 'Discord account';
  setText('sheetName', name);
  setText('sheetHandle', handle);
  const initial = String(name || 'J').trim().charAt(0).toUpperCase() || 'J';
  const imgs = [$('avatarImg'), $('sheetAvatarImg')];
  const fallbacks = [$('avatarFallback'), $('sheetAvatarFallback')];
  const avatarUrl = d.avatar || '';
  imgs.forEach((img, i) => {
    if (!img) return;
    if (avatarUrl) {
      img.src = avatarUrl;
      img.hidden = false;
      img.onerror = () => {
        img.hidden = true;
        if (fallbacks[i]) fallbacks[i].textContent = initial;
      };
    } else {
      img.hidden = true;
    }
    if (fallbacks[i]) fallbacks[i].textContent = initial;
  });
}

function isUnlimited(status) {
  return !!(status && (status.isAdmin || String(status.plan || '').toLowerCase() === 'unlimited'));
}

function updateCreditsUI(status) {
  if (!status) return;
  const prev = state.credits || {};
  if (status.valid || status.error) {
    const merged = { ...prev, ...status };
    if (status.valid) delete merged.error;
    state.credits = merged;
  }
  const s = state.credits || {};
  const unlimited = isUnlimited(s);
  const credits = Number(s.credits) || 0;
  const cost = Number(s.costPerMethod) || 10;

  setText('creditPillText', unlimited ? '∞' : String(credits));
  const pill = $('creditPill');
  if (pill) pill.classList.toggle('low', !unlimited && credits < cost);

  setText('sheetCredits', unlimited ? '∞' : String(credits));
  setText('sheetCost', String(cost));
  setText('sheetReset', formatReset(s.resetAt));
  const plan = String(s.plan || 'free').toUpperCase();
  setText('sheetPlan', plan);
  setText('runCost', unlimited ? 'Included' : `${cost} credits`);

  const plans = $('linkPlans');
  if (plans) plans.href = PLANS_URL;
  const support = $('linkSupport');
  if (support) support.href = SUPPORT_URL;
  const modalPlans = $('btnLowCreditsPlans');
  if (modalPlans) modalPlans.href = PLANS_URL;

  updateRunButton();
}

async function refreshCredits({ showError = false } = {}) {
  const user = state.user || auth.getStoredUser();
  if (!user) return null;
  const status = await auth.fetchCredits(user.username);
  if (status.valid) {
    lastCreditRefreshAt = Date.now();
    updateCreditsUI(status);
    return status;
  }
  const err = String(status.error || 'Could not load credits.');
  if (/locked to another phone|User not found|Please log in/i.test(err)) {
    auth.logout();
    state.user = null;
    state.credits = null;
    showAuth(err);
    return status;
  }
  if (showError) showToast(err, 'err');
  return status;
}

function openSheet(section) {
  updateAccountUI();
  if (state.credits) updateCreditsUI(state.credits);
  $('accountBackdrop').hidden = false;
  $('accountSheet').hidden = false;
  $('accountSheet').setAttribute('aria-hidden', 'false');
  if (section === 'redeem') {
    setTimeout(() => {
      try {
        $('redeemInput').focus();
      } catch (_) {}
    }, 260);
  }
}

function closeSheet() {
  const sheet = $('accountSheet');
  const backdrop = $('accountBackdrop');
  if (sheet) {
    sheet.hidden = true;
    sheet.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) backdrop.hidden = true;
}

function openLowCreditsModal(status) {
  const cost = Number(status.costPerMethod) || 10;
  const credits = Number(status.credits) || 0;
  setText(
    'lowCreditsText',
    `Jeje Method costs ${cost} credits per video and you have ${credits}. ` +
      'Redeem a code or get more credits, then try again.'
  );
  setText('lowCreditsReset', formatReset(status.resetAt));
  $('lowCreditsModal').hidden = false;
}

function hideModal() {
  const m = $('lowCreditsModal');
  if (m) m.hidden = true;
}

async function onRedeemClick() {
  const input = $('redeemInput');
  const btn = $('btnRedeem');
  const msg = $('redeemMsg');
  const code = (input && input.value ? input.value : '').trim();
  if (!code) {
    if (msg) {
      msg.textContent = 'Enter a redeem code first.';
      msg.className = 'redeem-msg err';
      msg.hidden = false;
    }
    return;
  }
  const user = state.user || auth.getStoredUser();
  if (!user) return;
  btn.disabled = true;
  if (msg) msg.hidden = true;
  const res = await auth.redeemCode(user.username, code);
  btn.disabled = false;
  if (res && res.valid) {
    if (msg) {
      msg.textContent = res.message || 'Code redeemed!';
      msg.className = 'redeem-msg ok';
      msg.hidden = false;
    }
    input.value = '';
    await refreshCredits({ showError: false });
    showToast('Code redeemed', 'ok');
  } else {
    const errText = (res && res.error) || 'Could not redeem code.';
    if (msg) {
      msg.textContent = errText;
      msg.className = 'redeem-msg err';
      msg.hidden = false;
    }
    if (/Please log in|session (?:has )?expired/i.test(errText)) {
      await refreshCredits({ showError: false });
    }
  }
}

function onLogoutClick() {
  if (state.busy) {
    showToast('Wait for the current video to finish (or cancel it) first.', 'err');
    return;
  }
  auth.logout();
  state.user = null;
  state.credits = null;
  state.file = null;
  state.result = null;
  closeSheet();
  hideModal();
  showAuth();
  showToast('Logged out', '');
}

// ── Video picker ─────────────────────────────────────────────────────────

function clearPreviewUrl() {
  if (state.previewUrl) {
    try {
      URL.revokeObjectURL(state.previewUrl);
    } catch (_) {}
    state.previewUrl = null;
  }
}

function resetFileSelection() {
  clearPreviewUrl();
  state.file = null;
  const input = $('fileInput');
  if (input) input.value = '';
  const pv = $('previewVideo');
  if (pv) {
    pv.removeAttribute('src');
    try {
      pv.load();
    } catch (_) {}
  }
}

function syncFileUI() {
  const hasFile = !!state.file;
  const empty = $('btnChooseVideo');
  const preview = $('filePreviewCard');
  if (empty) empty.hidden = hasFile;
  if (preview) preview.hidden = !hasFile;
  if (!hasFile) return;

  setText('fileName', state.file.name || 'video');
  setText('fileMeta', formatBytes(state.file.size));

  const pv = $('previewVideo');
  if (pv) {
    if (state.previewUrl && pv.src !== state.previewUrl) {
      pv.src = state.previewUrl;
      pv.addEventListener(
        'loadedmetadata',
        () => {
          const dur = Number.isFinite(pv.duration) ? formatDuration(pv.duration) : '';
          const dims = pv.videoWidth && pv.videoHeight ? `${pv.videoWidth}×${pv.videoHeight}` : '';
          const parts = [formatBytes(state.file ? state.file.size : 0)];
          if (dur) parts.push(dur);
          if (dims) parts.push(dims);
          setText('fileMeta', parts.join(' · '));
          try {
            if (pv.duration > 0.15) pv.currentTime = 0.1;
          } catch (_) {}
        },
        { once: true }
      );
    }
  }
}

function handleFile(file) {
  if (!file) return;
  const invalid = validateVideoFile(file);
  if (invalid) {
    setPickError(invalid);
    resetFileSelection();
    syncFileUI();
    updateRunButton();
    return;
  }
  setPickError('');
  clearPreviewUrl();
  state.file = file;
  try {
    state.previewUrl = URL.createObjectURL(file);
  } catch (_) {
    state.previewUrl = null;
  }
  syncFileUI();
  updateRunButton();
}

function updateRunButton() {
  const btn = $('btnRun');
  if (!btn) return;
  const s = state.credits;
  const unlimited = isUnlimited(s);
  const cost = s ? Number(s.costPerMethod) || 10 : 10;
  setText('runCost', unlimited ? 'Included' : `${cost} credits`);
  btn.disabled = !state.file || state.busy;
}

// ── Progress / result screens ────────────────────────────────────────────

function setProgress({ stage, percent, detail }) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  setText('progressPercent', `${pct}%`);
  const fill = $('progressBarFill');
  if (fill) fill.style.width = `${pct}%`;
  const track = $('progressTrack');
  if (track) track.setAttribute('aria-valuenow', String(pct));
  if (detail) setText('progressDetail', detail);
  const fname = $('progressFileName');
  if (fname && state.file) fname.textContent = state.file.name || 'video';

  if (!stage) return;
  state.activeStage = stage;
  const currentIndex = stage === 'done' ? state.stageOrder.length : state.stageOrder.indexOf(stage);
  document.querySelectorAll('#stepList .step-item').forEach((li) => {
    const step = li.getAttribute('data-step');
    const idx = state.stageOrder.indexOf(step);
    li.classList.remove('active', 'done', 'failed');
    if (idx < currentIndex) {
      li.classList.add('done');
      const dot = li.querySelector('.step-dot');
      if (dot) {
        dot.style.animationDuration = '1.1s';
        dot.style.visibility = 'visible';
      }
    } else if (idx === currentIndex && stage !== 'done') {
      li.classList.add('active');
    }
  });

  if (stage === 'patch') {
    const opt = $('stepDetailOptimize');
    if (opt && state.credits) opt.textContent = 'Optimize encoder · completed';
  }
}

function showProgressScreen() {
  hideScreens();
  showScreen('screen-progress');
  setProgress({ stage: 'optimize', percent: 1, detail: 'Preparing your video…' });
  const cancel = $('btnCancel');
  if (cancel) {
    cancel.disabled = false;
    cancel.textContent = 'Cancel';
  }
}

function showResultScreen() {
  const r = state.result;
  if (!r) return;
  showScreen('screen-result');
  const video = $('resultVideo');
  if (video) {
    video.src = r.url;
    try {
      video.load();
    } catch (_) {}
  }
  const bits = [r.filename, formatBytes(r.size)];
  bits.push(r.route === 'optimize' ? 'Cloud encode + Orion' : 'Direct Orion patch');
  if (r.changed > 0) bits.push('JejeMethod signature');
  setText('resultMeta', bits.join(' · '));
  const hint = $('saveHint');
  if (hint) hint.hidden = true;
  const save = $('btnSave');
  if (save) save.disabled = false;
}

function releaseResult() {
  if (state.result && state.result.url) {
    try {
      URL.revokeObjectURL(state.result.url);
    } catch (_) {}
  }
  state.result = null;
  const video = $('resultVideo');
  if (video) {
    video.removeAttribute('src');
    try {
      video.load();
    } catch (_) {}
  }
}

async function startRun() {
  if (state.busy || !state.file) return;
  const user = state.user || auth.getStoredUser();
  if (!user || !user.session) {
    showAuth();
    return;
  }

  const status = await refreshCredits({ showError: true });
  if (!status || !status.valid) return;
  const cost = Number(status.costPerMethod) || 10;
  if (!isUnlimited(status) && Number(status.credits) < cost) {
    openLowCreditsModal(status);
    return;
  }

  closeSheet();
  hideModal();
  releaseResult();
  state.busy = true;
  state.controller = new AbortController();
  updateRunButton();
  showProgressScreen();

  let succeeded = false;
  try {
    const result = await runJejeMethod(state.file, {
      username: user.username,
      hwid: auth.getDeviceId(),
      tz: auth.getTimezone(),
      session: user.session,
      signal: state.controller.signal,
      onProgress: (p) => setProgress(p),
    });

    state.result = {
      blob: result.blob,
      filename: result.filename,
      size: result.size,
      route: result.route,
      changed: result.changed,
      url: URL.createObjectURL(result.blob),
    };
    succeeded = true;

    // Charge once, after success (same rule as the desktop app).
    try {
      const charge = await auth.spendCredits(user.username, cost);
      if (charge && charge.valid) {
        updateCreditsUI(charge);
      } else {
        console.warn('[Credits] Could not deduct credits after success:', charge && charge.error);
        await refreshCredits({ showError: false });
      }
    } catch (e) {
      console.warn('[Credits] deduction failed:', e && e.message);
    }

    showResultScreen();
  } catch (e) {
    if (isAbortError(e)) {
      showPickScreen();
      showToast('Cancelled — no credits were used', '');
    } else {
      const msg = (e && e.message) || 'Something went wrong. Please try again.';
      showPickScreen();
      setPickError(msg);
      const progressEl = $('progressTitle');
      if (progressEl) progressEl.innerHTML = 'Running <span>JejeMethod</span>';
      showToast('JejeMethod could not finish', 'err');
    }
  } finally {
    state.busy = false;
    state.controller = null;
    updateRunButton();
    const cancel = $('btnCancel');
    if (cancel) {
      cancel.disabled = false;
      cancel.textContent = 'Cancel';
    }
    if (!succeeded) releaseResult();
  }
}

function onCancelClick() {
  if (!state.busy || !state.controller) return;
  const cancel = $('btnCancel');
  if (cancel) {
    cancel.disabled = true;
    cancel.textContent = 'Cancelling…';
  }
  try {
    state.controller.abort();
  } catch (_) {}
}

async function onSaveClick() {
  if (!state.result) return;
  const btn = $('btnSave');
  const hint = $('saveHint');
  btn.disabled = true;
  try {
    const out = await saveResult(state.result.blob, state.result.filename);
    if (out.method === 'cancelled') {
      hint.hidden = true;
    } else if (out.method === 'shared' || out.method === 'native-shared') {
      hint.hidden = false;
      hint.textContent = 'In the share sheet, tap “Save Video” to add it to Photos.';
    } else {
      hint.hidden = false;
      hint.textContent = `Downloaded ${state.result.filename}. On iPhone, open Files and save it to Photos from there.`;
    }
  } catch (e) {
    showToast((e && e.message) || 'Could not save the video.', 'err');
  } finally {
    btn.disabled = false;
  }
}

function onAnotherClick() {
  if (state.busy) return;
  releaseResult();
  resetFileSelection();
  setPickError('');
  syncFileUI();
  showPickScreen();
  refreshCredits({ showError: false });
}

// ── Login flows ──────────────────────────────────────────────────────────

async function enterMain() {
  const stored = auth.getStoredUser();
  if (!stored) {
    showAuth();
    return false;
  }
  state.user = stored;
  updateAccountUI();
  $('app').hidden = false;
  $('screen-auth').hidden = true;
  $('shell').hidden = false;
  showPickScreen();
  const status = await refreshCredits({ showError: true });
  return !!(status && status.valid);
}

async function startLoginClick() {
  if (state.loggingIn) return;
  state.loggingIn = true;
  setLoginBusy(true);
  showAuthError('');
  try {
    await auth.startDiscordLogin();
    // PWA: page navigates to Discord. Native: Capacitor hands the navigation
    // to system Safari. Control returns via:
    //   PWA    -> /#auth=<ticket>
    //   Native -> jejemethod://auth/callback?ticket=<ticket>
    state.loggingIn = false;
    setLoginBusy(false);
  } catch (e) {
    state.loggingIn = false;
    setLoginBusy(false);
    showAuthError((e && e.message) || 'Could not start Discord login.');
  }
}

async function finishLogin(ticket) {
  const user = await auth.completeDiscordLogin(ticket);
  state.user = user;
  updateAccountUI();
  const ok = await enterMain();
  if (ok) showToast(`Logged in as ${displayName(user)}`, 'ok');
  return ok;
}

async function finishTicketLogin(ticket) {
  if (state.loggingIn) return false;
  state.loggingIn = true;
  setLoginBusy(true);
  showAuthError('');
  try {
    await finishLogin(ticket);
    return true;
  } catch (e) {
    auth.discardLoginState();
    showAuth((e && e.message) || 'Discord login failed. Please try again.');
    return false;
  } finally {
    state.loggingIn = false;
    setLoginBusy(false);
  }
}

function authErrorMessage(code) {
  if (!code) return '';
  if (code === 'access_denied') return 'Discord login was cancelled.';
  if (code === 'login_failed') return 'Discord login failed. Please try again.';
  return code;
}

// PWA: /auth/callback hands the signed ticket back through the URL hash:
//   /#auth=<ticket>   or   /#auth_error=<reason>
// Using the hash means the ticket is never sent to a web server or logs.
async function processAuthResultFromHash() {
  const rawHash = String(window.location.hash || '').replace(/^#/, '');
  if (!rawHash) return false;
  const params = new URLSearchParams(rawHash);
  const hasTicket = params.has('auth');
  const hasError = params.has('auth_error');
  if (!hasTicket && !hasError) return false;

  const ticket = params.get('auth') || '';
  const error = params.get('auth_error') || '';
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch (_) {}

  if (ticket) {
    await finishTicketLogin(ticket);
    return true;
  }
  auth.discardLoginState();
  showAuth(authErrorMessage(error) || 'Discord login was cancelled.');
  return true;
}

let lastHandledDeepLink = '';

// Native (IPA): jejemethod://auth/callback?ticket=... (or ?error=...).
async function handleNativeAuthUrl(url) {
  const data = auth.parseNativeAuthUrl(url);
  if (!data) return false;
  if (data.ticket && data.ticket === lastHandledDeepLink) return true;
  if (data.ticket) lastHandledDeepLink = data.ticket;
  if (data.error) {
    auth.discardLoginState();
    showAuth(authErrorMessage(data.error));
    return true;
  }
  if (!data.ticket) return false;
  await finishTicketLogin(data.ticket);
  return true;
}

// When the user comes back to the app, catch a login handed back by the
// browser, and keep the balance fresh after returning from Photos / share.
async function onAppResume() {
  if (document.visibilityState !== 'visible') return;
  if (state.loggingIn) return;

  if (await processAuthResultFromHash()) return;

  if (!state.user) {
    const stored = auth.getStoredUser();
    if (stored) {
      state.loggingIn = true;
      try {
        state.user = stored;
        updateAccountUI();
        await enterMain();
      } finally {
        state.loggingIn = false;
      }
    }
    return;
  }

  // Coming back from the Photos picker / share sheet: keep the balance fresh.
  if (!state.busy && Date.now() - lastCreditRefreshAt > 20000) {
    refreshCredits({ showError: false });
  }
}

// ── Wiring ───────────────────────────────────────────────────────────────

function registerServiceWorker() {
  if (isNative()) return;
  if (!('serviceWorker' in navigator)) return;
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

function wireEvents() {
  const on = (id, evt, handler) => {
    const el = $(id);
    if (el) el.addEventListener(evt, handler);
  };

  on('btnLogin', 'click', startLoginClick);
  on('creditPill', 'click', () => openSheet());
  on('btnAccount', 'click', () => openSheet());
  on('btnCloseSheet', 'click', closeSheet);
  on('accountBackdrop', 'click', closeSheet);
  on('btnRedeem', 'click', onRedeemClick);
  on('redeemInput', 'keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onRedeemClick();
    }
  });
  on('btnLogout', 'click', onLogoutClick);

  on('btnLowCreditsClose', 'click', hideModal);
  on('btnLowCreditsRedeem', 'click', () => {
    hideModal();
    openSheet('redeem');
  });
  on('lowCreditsModal', 'click', (e) => {
    if (e.target === $('lowCreditsModal')) hideModal();
  });

  on('btnChooseVideo', 'click', () => {
    const input = $('fileInput');
    if (input) input.click();
  });
  on('btnChangeVideo', 'click', () => {
    const input = $('fileInput');
    if (input) input.click();
  });
  on('fileInput', 'change', (e) => {
    const file = e.target.files && e.target.files[0];
    handleFile(file);
  });

  on('btnRun', 'click', startRun);
  on('btnCancel', 'click', onCancelClick);
  on('btnSave', 'click', onSaveClick);
  on('btnAnother', 'click', onAnotherClick);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSheet();
      hideModal();
    }
  });

  document.addEventListener('visibilitychange', onAppResume);
  window.addEventListener('focus', () => {
    if (document.visibilityState === 'visible') onAppResume();
  });
  // PWA login hand-back can also arrive as a hash change while the app stays
  // alive (in-app browser returns to the already-open web app), or as a
  // bfcache restore. Both are idempotent thanks to the login guard.
  window.addEventListener('hashchange', () => {
    if (!state.loggingIn) processAuthResultFromHash();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) onAppResume();
  });
}

function finishBoot() {
  const loader = $('bootLoader');
  $('app').hidden = false;
  if (loader) {
    loader.classList.add('done');
    setTimeout(() => {
      loader.hidden = true;
    }, 380);
  }
}

async function registerNativeDeepLinks() {
  if (!isNative()) return;
  try {
    await auth.registerNativeAuthDeepLinks(handleNativeAuthUrl);
  } catch (_) {
    // deep link listener is best-effort; cold start via getInitialLaunchUrl still works
  }
}

async function boot() {
  wireEvents();
  registerServiceWorker();
  try {
    await auth.initDeviceId();
  } catch (_) {
    // getDeviceId() still provides a fallback ID.
  }
  await registerNativeDeepLinks();

  const versionEl = document.querySelector('.sheet-foot');
  if (versionEl) versionEl.textContent = `Device linked as your iPhone · JejeMethod Mobile v${APP_VERSION}`;

  // 1) PWA login result handed back through /#auth=<ticket> (or /#auth_error=...).
  let loginHandled = await processAuthResultFromHash();

  // 2) Native cold start opened from jejemethod://auth/callback?ticket=...
  //    (appUrlOpen only fires while the app is already running).
  if (!loginHandled && isNative()) {
    try {
      const launchUrl = await auth.getInitialLaunchUrl();
      if (launchUrl) loginHandled = await handleNativeAuthUrl(launchUrl);
    } catch (_) {
      // ignore an unreadable launch URL
    }
  }

  // 3) Returning user with a stored session, or the Discord login screen.
  if (!state.user) {
    const stored = auth.getStoredUser();
    if (stored) {
      state.user = stored;
      updateAccountUI();
      await enterMain();
    } else if (!loginHandled) {
      showAuth();
    }
  }

  finishBoot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
