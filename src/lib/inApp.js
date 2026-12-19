// The Kevi phone app (Capacitor, see /mobile) appends "KeviApp/<version>" to
// the web view's user agent. layout.js turns that into classes on <html>
// before the first paint; this module answers the same question in code.

export const IN_APP_RE = /KeviApp\//;

// 'ios' | 'android' | null (a browser, not the app)
export function appPlatform(userAgent) {
  const ua = userAgent ?? '';
  if (!IN_APP_RE.test(ua)) return null;
  return /Android/.test(ua) ? 'android' : 'ios';
}

export function currentAppPlatform() {
  if (typeof navigator === 'undefined') return null;
  return appPlatform(navigator.userAgent);
}

// Apple does not allow selling a digital subscription inside an iOS app other
// than through In-App Purchase (App Review Guideline 3.1.1). In the iOS app,
// plans are therefore shown but not sold, and nothing points to where they are
// sold (3.1.3(b), multiplatform services). Android and browsers are unchanged.
export function canSellInApp(platform) {
  return platform !== 'ios';
}
