'use client';
//
// A microphone for any text field: click, speak, and the words are added after
// what is already typed. Recognition runs on the device only — see
// src/lib/voiceInput.js for why. Where the browser cannot do that, nothing is
// rendered and typing works as it always did.
//
//   <MicButton value={text} onChange={setText} />          next to an input
//   <VoiceBox value={text} onChange={setText}>…</VoiceBox>  in a textarea's corner

import { useState, useEffect, useRef, useCallback } from 'react';
import { useTheme } from '@/lib/ThemeContext';
import {
  LANGS, LANG_STORAGE_KEY, SILENCE_MS, STOP_GRACE_MS,
  recognitionCtor, supportsLocal, localStatus, installLocal, forceLocal,
  pickLang, liveValue, errorState,
} from '@/lib/voiceInput';

// Every field on a page asks the same question; ask the browser once.
let statusPromise = null;
function loadStatuses(Ctor) {
  if (!statusPromise) {
    statusPromise = Promise.all(LANGS.map(l => localStatus(Ctor, l.code)))
      .then(list => Object.fromEntries(LANGS.map((l, i) => [l.code, list[i]])));
  }
  return statusPromise;
}

function readSavedLang() {
  try { return window.localStorage.getItem(LANG_STORAGE_KEY); } catch { return null; }
}
function saveLang(code) {
  try { window.localStorage.setItem(LANG_STORAGE_KEY, code); } catch { /* private mode */ }
}

export function useVoiceInput({ value, onChange }) {
  const [support,   setSupport]   = useState('checking'); // checking | none | ready
  const [statuses,  setStatuses]  = useState({});
  const [lang,      setLangState] = useState(null);
  const [listening, setListening] = useState(false);
  const [preparing, setPreparing] = useState(false);       // downloading a language pack
  const [problem,   setProblem]   = useState(null);        // null | denied | unavailable

  const recRef     = useRef(null);
  const timerRef   = useRef(null);
  const graceRef   = useRef(null);
  const valueRef   = useRef(value);
  const changeRef  = useRef(onChange);
  valueRef.current  = value;
  changeRef.current = onChange;

  useEffect(() => {
    const Ctor = recognitionCtor(typeof window === 'undefined' ? null : window);
    if (!supportsLocal(Ctor)) { setSupport('none'); return; }
    let alive = true;
    loadStatuses(Ctor).then(s => {
      if (!alive) return;
      const offered = LANGS.map(l => l.code).filter(c => s[c] && s[c] !== 'unavailable');
      if (offered.length === 0) { setSupport('none'); return; }
      setStatuses(s);
      setLangState(pickLang(offered, readSavedLang(), navigator.languages || [navigator.language]));
      setSupport('ready');
    });
    return () => { alive = false; };
  }, []);

  const clearTimer = () => { if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; } };
  // Stop politely, and if the recognizer never says it ended, drop it: the
  // button must always come back.
  const stop = useCallback(() => {
    clearTimer();
    const rec = recRef.current;
    if (!rec) { setListening(false); return; }
    try { rec.stop(); } catch { /* already stopped */ }
    clearTimeout(graceRef.current);
    graceRef.current = setTimeout(() => {
      if (recRef.current !== rec) return;
      try { rec.abort(); } catch { /* ignore */ }
      recRef.current = null;
      setListening(false);
    }, STOP_GRACE_MS);
  }, []);

  const armTimer = () => {
    clearTimer();
    timerRef.current = setTimeout(stop, SILENCE_MS);
  };

  useEffect(() => () => { clearTimer(); clearTimeout(graceRef.current); recRef.current?.abort(); }, []);

  const start = useCallback(async () => {
    const Ctor = recognitionCtor(window);
    if (!Ctor || !lang) return;
    setProblem(null);

    if (statuses[lang] !== 'available') {
      setPreparing(true);
      const ok = await installLocal(Ctor, lang);
      const now = ok ? await localStatus(Ctor, lang) : 'unavailable';
      setPreparing(false);
      setStatuses(s => ({ ...s, [lang]: now }));
      if (now !== 'available') { setProblem('unavailable'); return; }
    }

    const rec = new Ctor();
    // Not on-device means not at all.
    if (!forceLocal(rec)) { setProblem('unavailable'); return; }
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;

    const base = valueRef.current || '';
    rec.onresult = e => { armTimer(); changeRef.current?.(liveValue(base, e.results)); };
    rec.onerror  = e => { const p = errorState(e.error); if (p) setProblem(p); };
    rec.onend    = () => {
      clearTimer();
      if (recRef.current !== rec) return;   // a newer one is running
      clearTimeout(graceRef.current);
      recRef.current = null;
      setListening(false);
    };

    recRef.current = rec;
    try {
      rec.start();
      setListening(true);
      armTimer();
    } catch {
      recRef.current = null;
      setListening(false);
    }
  }, [lang, statuses]);

  const toggle = useCallback(() => (listening ? stop() : start()), [listening, start, stop]);

  const offered = LANGS.filter(l => statuses[l.code] && statuses[l.code] !== 'unavailable');
  const setLang = useCallback(code => { setLangState(code); saveLang(code); }, []);

  return { support, listening, preparing, problem, lang, offered, setLang, toggle };
}

function MicIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
      <path d="M12 17.5V21" />
    </svg>
  );
}

export function MicButton({ value, onChange, size = 32, stacked = false, style }) {
  const { CORAL: A, MUTED, BORDER } = useTheme();
  const v = useVoiceInput({ value, onChange });
  const [hover, setHover] = useState(false);

  if (v.support !== 'ready') return null;

  const short = LANGS.find(l => l.code === v.lang)?.short || '';
  const disabled = v.problem === 'denied' || v.preparing;
  const title =
    v.problem === 'denied'      ? 'Microphone access is blocked — allow it in the browser’s site settings to dictate'
  : v.problem === 'unavailable' ? 'Voice typing is not available for this language on this device'
  : v.preparing               ? 'Downloading the voice model — once, it stays on your device'
  : v.listening               ? 'Listening… click to stop'
  :                             `Dictate (${short}) — speech is recognised on your device, never sent anywhere`;

  const cycleLang = () => {
    const i = v.offered.findIndex(l => l.code === v.lang);
    v.setLang(v.offered[(i + 1) % v.offered.length].code);
  };

  const active = v.listening || v.preparing;
  const tint = `color-mix(in srgb, ${A} 14%, transparent)`;

  return (
    <span style={{ display: 'inline-flex', flexDirection: stacked ? 'column-reverse' : 'row', alignItems: 'center', gap: stacked ? 3 : 2, flexShrink: 0, ...style }}>
      {v.offered.length > 1 && (
        <button type="button" onClick={cycleLang} disabled={v.listening || v.preparing}
          title="Dictation language" aria-label={`Dictation language: ${short}. Click to switch`}
          style={{
            height: size - 8, padding: '0 5px', borderRadius: 6, border: `1px solid ${BORDER}`,
            background: 'transparent', color: MUTED, fontSize: 10, fontWeight: 600, letterSpacing: '0.04em',
            cursor: v.listening ? 'default' : 'pointer', fontFamily: 'inherit', opacity: v.listening ? 0.5 : 1,
          }}>
          {short}
        </button>
      )}
      <button type="button" onClick={v.toggle} disabled={disabled}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        title={title} aria-label={title} aria-pressed={v.listening}
        className={active ? 'kevi-mic-live' : undefined}
        style={{
          width: size, height: size, borderRadius: '50%', border: 'none', padding: 0,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          background: active ? tint : hover && !disabled ? tint : 'transparent',
          color: active || (hover && !disabled) ? A : MUTED,
          cursor: disabled ? 'not-allowed' : 'pointer', opacity: v.problem === 'denied' ? 0.45 : 1,
          transition: 'background 0.15s, color 0.15s',
          '--kevi-mic': A,
        }}>
        <MicIcon size={Math.round(size * 0.5)} />
      </button>
    </span>
  );
}

// A textarea with the microphone in its top-right corner. Give the textarea
// some right padding so text does not run under the button.
export function VoiceBox({ value, onChange, children }) {
  return (
    <div style={{ position: 'relative' }}>
      {children}
      <MicButton value={value} onChange={onChange} size={30} stacked
        style={{ position: 'absolute', top: 7, right: 7 }} />
    </div>
  );
}
