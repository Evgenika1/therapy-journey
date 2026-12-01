// Dictation for the text fields, on the browser's own speech recognition.
//
// On-device only, on purpose. Web Speech in Chrome sends audio to Google's
// servers by default, and Safari's goes to Apple — for a diary or session
// notes that is health data leaving to a party our privacy policy does not
// name. Recent Chrome can recognise speech on the device instead
// (`processLocally`); where it cannot, for the browser or for the language, the
// microphone is simply not offered. Nothing here touches our server either.
//
// This file is the part without React, so it can be tested in node.

// Russian is plain 'ru' on purpose: Chrome's on-device recognizer reports
// 'ru-RU' as available, hears the speech, and then never returns text or
// ends. 'ru' works. (Chrome 157, checked 2026-12-01.)
export const LANGS = [
  { code: 'en-US', short: 'EN' },
  { code: 'ru',    short: 'RU' },
];

export const LANG_STORAGE_KEY = 'kevi.voiceLang';

// How long silence may last before listening stops by itself.
export const SILENCE_MS = 8000;

// After stop(), how long to wait for the recognizer's own 'end' before giving
// up on it. A recognizer that hangs must not leave the button stuck.
export const STOP_GRACE_MS = 1500;

export function recognitionCtor(win) {
  if (!win) return null;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

// The browser can be asked about on-device recognition at all. The spec's shape
// is `available({ langs, processLocally })`; an earlier Chrome draft had
// `availableOnDevice(lang)`. Without either, there is no way to know that audio
// stays on the device, so the answer is no.
export function supportsLocal(Ctor) {
  return !!Ctor && (typeof Ctor.available === 'function' || typeof Ctor.availableOnDevice === 'function');
}

const KNOWN = new Set(['available', 'downloadable', 'downloading', 'unavailable']);

// 'available' | 'downloadable' | 'downloading' | 'unavailable'. Never throws.
export async function localStatus(Ctor, lang) {
  if (!supportsLocal(Ctor)) return 'unavailable';
  try {
    const raw = typeof Ctor.available === 'function'
      ? await Ctor.available({ langs: [lang], processLocally: true })
      : await Ctor.availableOnDevice(lang);
    return KNOWN.has(raw) ? raw : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

// Downloads the language pack. Chrome wants this inside a click.
export async function installLocal(Ctor, lang) {
  try {
    if (typeof Ctor.install === 'function') return !!(await Ctor.install({ langs: [lang], processLocally: true }));
    if (typeof Ctor.installOnDevice === 'function') return !!(await Ctor.installOnDevice(lang));
  } catch { /* fall through */ }
  return false;
}

// Asks the recognizer to stay on the device. Returns false if the instance
// offers no such switch — then it must not be started.
export function forceLocal(rec) {
  if (!rec) return false;
  if ('processLocally' in rec) { rec.processLocally = true; return rec.processLocally === true; }
  if ('mode' in rec) { rec.mode = 'ondevice-only'; return rec.mode === 'ondevice-only'; }
  return false;
}

// The interface is English, but someone whose browser speaks Russian most
// likely dictates in Russian.
export function defaultLang(languages = []) {
  const first = String((languages && languages[0]) || '').toLowerCase();
  return first.startsWith('ru') ? 'ru' : 'en-US';
}

// A saved choice wins if it is still on offer, then the browser's language,
// then whatever is on offer.
export function pickLang(available, saved, languages) {
  if (!available || available.length === 0) return null;
  if (saved && available.includes(saved)) return saved;
  const guess = defaultLang(languages);
  return available.includes(guess) ? guess : available[0];
}

// Dictated text goes after what is already typed, never instead of it.
export function appendText(base, addition) {
  const add = String(addition || '').replace(/\s+/g, ' ').trim();
  const b = String(base || '');
  if (!add) return b;
  if (!b) return add;
  return /\s$/.test(b) ? b + add : b + ' ' + add;
}

// Splits a SpeechRecognitionResultList into what is settled and what is still
// being heard. Works on anything array-like with `isFinal` and `[0].transcript`.
export function readResults(results) {
  let final = '';
  let interim = '';
  for (let i = 0; i < (results?.length || 0); i++) {
    const r = results[i];
    const t = r?.[0]?.transcript || '';
    if (r?.isFinal) final = appendText(final, t);
    else interim = appendText(interim, t);
  }
  return { final, interim };
}

// What the field shows while listening: the typed text, then everything heard.
export function liveValue(base, results) {
  const { final, interim } = readResults(results);
  return appendText(base, appendText(final, interim));
}

// What an error means for the button.
export function errorState(code) {
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'denied';
  if (code === 'language-not-supported') return 'unavailable';
  return null; // no-speech, aborted, network… — just stop and stay usable
}
