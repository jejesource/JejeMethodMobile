// Thin wrapper around Capacitor plugins so the same code runs as a normal PWA
// (browser) and inside the native iOS (IPA) wrapper.
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';

export function isNative() {
  try {
    return Capacitor.isNativePlatform();
  } catch (_) {
    return false;
  }
}

// Opens an external URL (Discord OAuth).
//
// Native iOS: Capacitor's WKWebView cancels top-level navigations to outside
// origins and opens them with UIApplication.open() — i.e. in system Safari.
// That matters for OAuth: the hosted callback page (/auth/callback) finishes
// the exchange and then redirects to jejemethod://auth/callback?ticket=...,
// which system Safari hands back to the installed app.
// (SFSafariViewController / @capacitor/browser cannot open custom URL schemes,
// so it is intentionally not used.)
//
// PWA: iOS opens out-of-scope links in an in-app Safari view; when the
// callback redirects back into the web app's scope (/#auth=<ticket>), iOS
// closes that view and loads the result in the installed web app.
export async function openExternalBrowser(url) {
  window.location.href = url;
}

// Native cold start from a deep link: App.getLaunchUrl() returns the URL that
// launched the app (the appUrlOpen event only fires while already running).
export async function getInitialUrl() {
  if (!isNative()) return null;
  try {
    const res = await App.getLaunchUrl();
    return (res && res.url) || null;
  } catch (_) {
    return null;
  }
}

export async function onAppUrlOpen(handler) {
  if (!isNative()) return () => {};
  const listener = await App.addListener('appUrlOpen', (event) => {
    try {
      handler(event.url);
    } catch (_) {
      // ignore malformed deep links
    }
  });
  return () => {
    try {
      listener.remove();
    } catch (_) {
      // ignore
    }
  };
}
