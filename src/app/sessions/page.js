'use client';
import { useState, useEffect, useRef, Suspense } from 'react';
import ChatText from '@/components/ChatText';
import { MicButton, VoiceBox } from '@/components/VoiceInput';
import { useSearchParams, useRouter } from 'next/navigation';
import AppLayout from '@/components/AppLayout';
import { useAuth } from '@/components/AuthProvider';
import { useTheme } from '@/lib/ThemeContext';
import { sessions as sessionsApi, emotions as emotionsApi, aiChats, homework as homeworkApi, topics as topicsApi } from '@/lib/api';
import { pendingTopics, prefillNotes } from '@/lib/sessionTopics';
import { ALLOWED_EXT, MAX_UPLOAD_BYTES, extOf, tooLargeMessage, unsupportedTypeMessage } from '@/lib/audioUpload';
import {
  savePendingRecording, loadPendingRecording, loadPendingRecordings, clearPendingRecording, savePendingTranscript,
  startLiveRecording, appendLiveChunks, finalizeLiveRecording, markPendingNoSpeech,
} from '@/lib/recordingStore';
import { finishRecording, shouldClearHeldAudioOnClose, shouldAutoOpenRecordModal, stopRecorder, needsStopConfirmation, SHORT_STOP_SECONDS } from '@/lib/recordingOutcome';
import {
  uploadToStorage, startTranscription, pollTranscript, TranscribeError, forgetTranscriptAtProvider,
  rememberPendingJob, forgetPendingJob, loadPendingJob, loadPendingAudioPath, loadPendingRecordingId,
} from '@/lib/transcribeClient';
import { AUDIO_BUCKET, audioPath as newAudioPath, storageContentType } from '@/lib/audioStorage';
import {
  parseSpeakerTurns, stripSpeakerMarkers,
  detectSessionLang, groupSessions,
} from '@/lib/transcriptFormat';
import {
  LEGACY_ANALYSIS_FIELDS, analysisToText, hasValue, fieldsForKind, analysisKind,
} from '@/lib/analysisFormat';
import { CBT_PRESETS } from '@/lib/chatPresets';
import Link from 'next/link';
import { myUsage } from '@/lib/usageClient';
import { setBusy } from '@/lib/busyState';
import { holdScreenAwake } from '@/lib/wakeLock';
import { recordingWasCut, cutNote } from '@/lib/freeTrial';
import { mixAudioStreams } from '@/lib/mixAudio';
import { blockedMessage, mayStartRecording } from '@/lib/plans';
import SuggestionList from '@/components/SuggestionList';
import { proposedTasks, reconcileHomework, describeTask } from '@/lib/sessionHomework';
import { aiTopics, reconcileTopics } from '@/lib/sessionTopics';
import { readLastKind, rememberKind, kindOf, normalizeKind, SESSION_KINDS, KIND_LABELS } from '@/lib/sessionKind';
import { previousGoals, GOAL_STATUS_LABELS } from '@/lib/coachingGoals';
import { sessionChatIntro, suggestionsForKind, GENERAL_CHAT_INTRO, historyContextBlock } from '@/lib/chatPrompts';

// ─── helpers ──────────────────────────────────────────────────────────────────
const SESSION_MOODS = [
  { emoji: '😞', intensity: 2 },
  { emoji: '😟', intensity: 4 },
  { emoji: '😐', intensity: 6 },
  { emoji: '🙂', intensity: 8 },
  { emoji: '😊', intensity: 10 },
];

function fmt(s) {
  if (!s) return '';
  const m = Math.floor(s / 60), sec = s % 60;
  return `${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
}

// "10:32 AM"
function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// "23 sec" / "5 min" / "5 min 12 sec"
function fmtDuration(sec) {
  if (!sec) return '';
  if (sec < 60) return `${sec} sec`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return s ? `${m} min ${s} sec` : `${m} min`;
}

// Display title. Untitled sessions derive their name from created_at (the DB
// timestamp) — NOT the browser clock — so the date can't drift if the local
// machine's clock is wrong.
function sessionTitle(s) {
  if (s?.title) return s.title;
  return s?.created_at ? `Session ${new Date(s.created_at).toLocaleDateString()}` : 'Untitled';
}



// Empty-state chat panel copy. One language, like the rest of the interface —
// what the model writes back is a separate decision, made from the language of
// the transcripts (see langRule in sendChat).
const CHAT_COPY = {
  askSessions: 'Ask about your sessions',
  ask: t => `Ask about "${t}"`,
  tryOne: 'Try one of these to get started:',
  cbtLabel: 'Or work with a thought:',
  disclaimer: 'Kevi can make mistakes and is not a replacement for therapy. In crisis, reach out to a professional.',
};



// Silence detection. Whole-file mean RMS is the WRONG statistic — long therapy
// pauses dilute it below any threshold, so real speech reads as silent. Instead
// we look at the loudest ~1s window: if any second reaches speech-level energy,
// the recording is not silent. We only skip transcription when the windowed RMS
// AND the sample peak both indicate silence, so a genuinely quiet-but-real
// recording is never dropped — a false skip loses data, a false pass merely
// costs one API round-trip that returns empty.
// (thresholds live in @/lib/recordingOutcome, next to the rule that uses them)

const HEADSET_RE = /bluetooth|airpods|headset|headphone|buds|jbl|bose|sony wh|beats/i;
const BUILT_IN_RE = /built-in|встроен|macbook/i;

function getSupportedMimeType() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  return types.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

// MediaRecorder defaults to ~128 kbps, which turned a 91-minute session into an
// 84.7 MB upload that never made it to AssemblyAI. Speech recognition does not
// need music-grade audio: Opus at 32 kbps is comfortably intelligible speech and
// makes the same session ~21 MB. This is the single biggest reason long
// recordings failed to upload.
const SPEECH_BITS_PER_SECOND = 32000;

// While recording, captured audio is written to IndexedDB every this many
// 1-second chunks — the most a closed tab or a crash can cost.
const LIVE_FLUSH_CHUNKS = 5;

// Lightweight VU-meter shown during recording. Passive AnalyserNode tap on the
// MediaRecorder stream — source.connect(analyser) only, NEVER connected to
// destination, so it cannot alter the recorded signal. Uses requestAnimationFrame
// (not setInterval, so it doesn't touch the recording timer) and lives in its own
// component so the ~60fps updates don't re-render the whole page.
function AudioLevelMeter({ stream, tabTracks, source, paused, A, MUTED, TEXT }) {
  const [bars, setBars] = useState(() => new Array(9).fill(0));
  const [silentTooLong, setSilentTooLong] = useState(false);
  // Online call: the call's own sound, watched apart from the mix. With
  // headphones the mic cannot pick the other person up, so if the shared tab
  // stays silent the recording holds only one voice. Say so while it can be fixed.
  const [callHeard, setCallHeard] = useState(false);
  const [callSilentTooLong, setCallSilentTooLong] = useState(false);
  const silentSinceRef = useRef(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused; // keep the rAF loop (deps: [stream]) reading the live value
  useEffect(() => {
    if (!stream) return;
    silentSinceRef.current = null;
    setSilentTooLong(false);
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 64; // tiny — 32 bins
    src.connect(analyser); // passive tap — analyser is NOT connected onward
    const data = new Uint8Array(analyser.frequencyBinCount);
    let tabAnalyser = null, tabSrc = null, tabData = null, callSince = performance.now(), callEver = false;
    if (tabTracks?.length) {
      tabSrc = ctx.createMediaStreamSource(new MediaStream(tabTracks));
      tabAnalyser = ctx.createAnalyser();
      tabAnalyser.fftSize = 64;
      tabSrc.connect(tabAnalyser); // passive tap, like the one above
      tabData = new Uint8Array(tabAnalyser.frequencyBinCount);
    }
    setCallHeard(false); setCallSilentTooLong(false);
    let raf;
    const tick = () => {
      if (tabAnalyser) {
        tabAnalyser.getByteFrequencyData(tabData);
        const t = performance.now();
        const callActive = Array.from({ length: 9 }, (_, i) => tabData[i * 2] / 255).some(b => b > 0.08);
        if (callActive || pausedRef.current) callSince = t;
        if (callActive && !callEver) { callEver = true; setCallHeard(true); }
        // Before the call has made any sound, 15 s; after, a long pause in the
        // conversation is normal, so only a full minute of silence counts.
        setCallSilentTooLong(t - callSince > (callEver ? 60000 : 15000));
      }
      analyser.getByteFrequencyData(data);
      const next = Array.from({ length: 9 }, (_, i) => data[i * 2] / 255);
      setBars(next);
      // Warn if the level has been near-zero continuously for > 10s. Skip while
      // paused — silence is expected then, not a fault.
      const active = next.some(b => b > 0.08);
      const isPaused = pausedRef.current;
      const now = performance.now();
      if (active || isPaused) silentSinceRef.current = null;
      else if (silentSinceRef.current == null) silentSinceRef.current = now;
      setSilentTooLong(!isPaused && !active && silentSinceRef.current != null && now - silentSinceRef.current > 10000);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      try { src.disconnect(); } catch {}
      try { tabSrc?.disconnect(); } catch {}
      try { ctx.close(); } catch {}
    };
  }, [stream, tabTracks]);
  const active = bars.some(b => b > 0.08);
  const warning = source === 'online'
    ? '⚠️ No sound coming through — check that the call\u2019s tab is shared with audio and your microphone works'
    : '⚠️ The microphone is picking up nothing — check the right one is selected';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 40 }}>
        {bars.map((b, i) => (
          <div key={i} style={{
            width: 5,
            height: Math.max(6, b * 44),
            background: A,
            opacity: paused ? 0.35 : 0.5 + b * 0.5,
            borderRadius: 999,
            transition: 'height 0.06s linear, opacity 0.12s linear',
          }} />
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        <div style={{ width: 7, height: 7, borderRadius: '50%', background: paused ? MUTED : (active ? A : MUTED), transition: 'background 0.2s' }} />
        <span style={{ fontSize: 12.5, color: paused ? MUTED : (active ? TEXT : MUTED), fontWeight: 500 }}>{paused ? 'Paused' : (active ? 'Hearing your voice' : 'Listening…')}</span>
      </div>
      {tabTracks?.length > 0 && !paused && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <div style={{ width: 7, height: 7, borderRadius: '50%', background: callHeard ? A : MUTED, transition: 'background 0.2s' }} />
          <span style={{ fontSize: 12.5, color: callHeard ? TEXT : MUTED, fontWeight: 500 }}>{callHeard ? 'Hearing the call' : 'Waiting for sound from the call…'}</span>
        </div>
      )}
      {tabTracks?.length > 0 && callSilentTooLong && !silentTooLong && (
        <p style={{ fontSize: 12.5, color: '#DC2626', fontWeight: 500, margin: 0, textAlign: 'center', lineHeight: 1.5, maxWidth: 340 }}>
          ⚠️ No sound is coming from the call, so only your voice is being recorded. Stop, press Record again and pick
          the browser tab where the call is playing (Meet, or Zoom opened in Chrome), with “Share tab audio” on.
          For a call in the Zoom or Teams app, pick “Entire screen” and turn on “Share system audio”.
        </p>
      )}
      {silentTooLong && (
        <p style={{ fontSize: 12.5, color: '#DC2626', fontWeight: 500, margin: 0, textAlign: 'center', lineHeight: 1.5 }}>{warning}</p>
      )}
    </div>
  );
}

function parseAI(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return { overview: raw }; }
}

// ─── Main component ────────────────────────────────────────────────────────────
function SessionsPageInner() {
  const { supabase, user } = useAuth();
  const { BG, SURFACE, BORDER, MUTED, H1: TEXT, CORAL: A, ACCENT_DEEP, isDark } = useTheme();
  const searchParams = useSearchParams();
  const router = useRouter();

  // sessions list
  const [sessions,        setSessions]        = useState([]);
  const sessionLang = detectSessionLang(sessions);
  const [loading,         setLoading]         = useState(true);
  const [searchQuery,     setSearchQuery]     = useState('');
  const [selectedSession, setSelectedSession] = useState(null);
  const [activeTab,       setActiveTab]       = useState('summary');
  const [sessionNotes,    setSessionNotes]    = useState('');
  const [savingNotes,     setSavingNotes]     = useState(false);

  // Manual transcript entry/editing — the only way back for a session whose
  // transcription failed, and the way to fix ASR mistakes in one that succeeded.
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [transcriptDraft,   setTranscriptDraft]   = useState('');
  const [savingTranscript,  setSavingTranscript]  = useState(false);
  const [transcriptError,   setTranscriptError]   = useState('');
  const [analysing,       setAnalysing]       = useState(false);
  const [analyseError,    setAnalyseError]    = useState('');
  const [kindError,   setKindError]   = useState('');

  // recording modal
  const [showModal,          setShowModal]          = useState(false);
  const [isCapturing,        setIsCapturing]        = useState(false);
  const [isPaused,           setIsPaused]           = useState(false);
  const [isTranscribing,     setIsTranscribing]     = useState(false);
  const [isReview,           setIsReview]           = useState(false);
  const [seconds,            setSeconds]            = useState(0);
  const [transcript,         setTranscript]         = useState('');
  const [recNotes,           setRecNotes]           = useState('');
  // The topics prefilled into the notes for this recording, so the saved panel
  // can offer to tick them off afterwards.
  const [prefilledTopics,    setPrefilledTopics]    = useState([]);
  const [markingTopics,      setMarkingTopics]      = useState(false);
  const [topicsMarked,       setTopicsMarked]       = useState(false);
  const [recTitle,           setRecTitle]           = useState(''); // name typed on the Dashboard
  const [saving,             setSaving]             = useState(false);
  const [saved,              setSaved]              = useState(false);
  const [showPreMood,        setShowPreMood]        = useState(false);
  const [preRecordMoodIdx,   setPreRecordMoodIdx]   = useState(null);
  const [captureSource,      setCaptureSourceRaw]   = useState('mic');
  const [showMicPicker,      setShowMicPicker]      = useState(false);
  const setCaptureSource = (v) => { setCaptureSourceRaw(v); try { localStorage.setItem('kevi.captureSource', v); } catch {} };
  useEffect(() => { try { const v = localStorage.getItem('kevi.captureSource'); if (v === 'mic' || v === 'online') setCaptureSourceRaw(v); } catch {} }, []); // 'mic' (microphone: one click, works with the Zoom app on speakers) | 'online' (call tab + mic, for headphones)
  // Therapy or coaching, chosen in the record window too (it used to be only on
  // the Dashboard, and a recording started here silently took the last one).
  // rememberKind stores it, and saving reads it back with readLastKind.
  const [recKind,            setRecKind]            = useState('therapy');
  const mixRef = useRef(null);
  // Free minutes left when this recording started (trial accounts only), so
  // the screen can say when the recording runs past them. null otherwise.
  const trialLeftRef = useRef(null);
  // Storage path of a cut trial recording's audio, kept for a full transcript
  // once a plan is chosen; saved with the session.
  const fullAudioRef = useRef(null);
  // "Transcribe the whole session" on a cut trial session: idle | running | error.
  const [fullTx,             setFullTx]             = useState('idle');
  const [fullTxMsg,          setFullTxMsg]          = useState(''); // the mixer of an online session, so stop can end its source tracks
  const [micDevices,         setMicDevices]         = useState([]);
  const [selectedMicId,      setSelectedMicId]      = useState('');

  // The recorded audio is held until the session is SAVED, not until it is
  // transcribed — a failed upload must never cost the user the recording.
  // { id, blob, mimeType, recordedAt, fromRecovery } — id is its record in IndexedDB
  const pendingAudioRef = useRef(null);
  const [transcribeFailed, setTranscribeFailed] = useState(false); // → show Retry
  const [uploadProgress,   setUploadProgress]   = useState(0);
  // Recordings held in IndexedDB with no saved session — each gets its own banner.
  const [recovered,        setRecovered]        = useState([]);
  const [confirmStop,      setConfirmStop]      = useState(false); // Stop pressed under SHORT_STOP_SECONDS
  const [confirmDelete,    setConfirmDelete]    = useState(false); // Delete pressed on Review
  // Set when the account may not record (no plan, or the period's sessions
  // are used up): why, so the notice can say it.
  const [limitReason,      setLimitReason]      = useState(null);
  const [checkingRec,      setCheckingRec]      = useState(false); // the allowance read before Record opens
  // Whether this account is on the free trial, read once on load so the
  // Upload button can say up front that it is for paid plans. Only a label:
  // pickImportFile re-checks on click, and the server refuses it either way.
  const [onTrial,          setOnTrial]          = useState(false);

  // Paste an existing transcript (Zoom export, notes, another app) — a session
  // with text but no audio.
  const [showPaste,   setShowPaste]   = useState(false);
  const [pasteTitle,  setPasteTitle]  = useState('');
  const [pasteText,   setPasteText]   = useState('');
  const [pasteSaving, setPasteSaving] = useState(false);
  const [pasteError,  setPasteError]  = useState('');

  // Import audio (upload a file → AssemblyAI → session)
  const importInputRef = useRef(null);
  const [showImport,     setShowImport]     = useState(false);
  const [importFileName, setImportFileName] = useState('');
  const [importStage,    setImportStage]    = useState(''); // uploading|processing|done|error
  const [importProgress, setImportProgress] = useState(0);
  const [importError,    setImportError]    = useState('');
  const [postRecordMoodIdx,  setPostRecordMoodIdx]  = useState(null);
  const [postMoodSaved,      setPostMoodSaved]      = useState(false);
  const [savingMood,         setSavingMood]         = useState(false);
  const [speechError,        setSpeechError]        = useState('');
  // True while the browser's permission prompt for the mic (or tab) is open.
  const [awaitingAccess,     setAwaitingAccess]     = useState(false);
  const [saveError,          setSaveError]          = useState('');

  // right panel chat
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput,    setChatInput]    = useState('');
  const [chatLoading,  setChatLoading]  = useState(false);
  const [sessionChatId, setSessionChatId] = useState(null);
  const [attachContext, setAttachContext] = useState(true);
  // Set when a CBT preset is used and kept for the rest of the thread, so the
  // follow-up turns stay in the same register. Cleared by New chat.
  const [chatDirective, setChatDirective] = useState(null);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const chatBottomRef = useRef(null);

  const timerRef       = useRef(null);
  const mediaRef       = useRef(null);
  const chunksRef      = useRef([]);
  // Writing the recording to IndexedDB while it happens (recordingStore.js):
  // the live record's id (or a promise of it), chunks not yet written, the
  // next chunk number, and the chain that keeps writes in order.
  // Why a recording stopped on its own (mic gone, recorder error), shown once
  // it has been held. And the latest stopRecording, for listeners attached at
  // start, which would otherwise call a stale copy with a stale timer.
  const stopNoteRef    = useRef('');
  const stopRecordingRef = useRef(null);
  const liveRef        = useRef({ id: null, idPromise: null, queue: [], seq: 0, chain: Promise.resolve(), mimeType: '' });
  const startGuardRef  = useRef(false); // sync re-entry guard — survives the getUserMedia await
  const recordParamHandled = useRef(false); // one-shot for the ?record=true auto-open effect

  // Live captions during recording were removed: AssemblyAI's v3 realtime stream
  // is English-only (garbage on Russian) and its output was always discarded, and
  // tapping the mic with a second AudioContext risked corrupting the recording.
  // The batch transcript produced after Stop is the source of truth.

  // ── load sessions ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!supabase) return;
    sessionsApi.list(supabase)
      .then(d => { setSessions(d); setLoading(false); })
      .catch(() => setLoading(false));
  }, [supabase]);

  // ── auto-open record modal from URL param ────────────────────────────────────
  useEffect(() => {
    if (recordParamHandled.current) return; // Strict Mode double-invokes effects on mount
    if (searchParams.get('record') === 'true') {
      recordParamHandled.current = true;
      const preMoodParam = searchParams.get('preMood');
      // Reloading this URL must not cover the recovery banner with an empty
      // record modal — that is the only way back to a held recording.
      (async () => {
        const held = await loadPendingRecordings().catch(() => []);
        if (!shouldAutoOpenRecordModal({
          wantsRecord: true, hasHeldRecording: held.length > 0, hasPendingJob: !!loadPendingJob(),
        })) { router.replace('/sessions'); return; }
        await openRecordGuarded(
          preMoodParam !== null ? Number(preMoodParam) : undefined,
          searchParams.get('name') || '',
        );
        router.replace('/sessions');
      })();
    }
  }, [searchParams]);

  // ── scroll chat to bottom ────────────────────────────────────────────────────
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages]);

  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;
    myUsage(supabase)
      .then(u => { if (!cancelled) setOnTrial(u?.allowance?.source === 'trial'); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [supabase]);

  useEffect(() => { if (showPreMood) setRecKind(readLastKind()); }, [showPreMood]);

  // Keep the screen on for as long as a recording runs (see wakeLock.js).
  useEffect(() => {
    if (!isCapturing) return;
    return holdScreenAwake();
  }, [isCapturing]);

  // Keep the "Kevi has been updated" card away while a reload would cost work.
  // The whole recording window counts, not just the seconds of capture: the
  // card also appeared over the microphone-permission step.
  const busyNow = showModal || isCapturing || isTranscribing || awaitingAccess
    || importStage === 'uploading' || importStage === 'processing';
  useEffect(() => { setBusy(busyNow); }, [busyNow]);
  useEffect(() => () => setBusy(false), []);

  // ── select session ────────────────────────────────────────────────────────────
  function selectSession(s) {
    setKindError('');
    // The panels render into the same centre column as the session detail, so
    // an open one would swallow the click: the row highlights in the list and
    // nothing else appears to happen. Close Paste — but only when it is empty,
    // so a half-written transcript is never discarded by a stray click. The
    // other three panels are left alone deliberately: each has work running
    // behind it (a recording, an upload, a meeting bot) that must not be
    // dismissed by selecting a session.
    if (showPaste && !pasteText.trim()) closePaste();
    setSelectedSession(s);
    setActiveTab('summary');
    setSessionNotes(s.notes || '');
    // Never carry another session's draft across — seed from the one just opened.
    setEditingTranscript(false);
    setTranscriptDraft(s.transcript || '');
    setTranscriptError('');
    setChatMessages([]);
    setSessionChatId(null);
    setFullTx('idle'); setFullTxMsg('');
  }

  // ── load persisted chat for selected session ─────────────────────────────────
  useEffect(() => {
    if (!supabase || !selectedSession) return;
    let cancelled = false;
    aiChats.forSession(supabase, selectedSession.id).then(chat => {
      if (cancelled || !chat) return;
      setSessionChatId(chat.id);
      setChatMessages(Array.isArray(chat.messages) ? chat.messages : []);
    }).catch(e => console.error('[Sessions] load chat:', e?.message));
    return () => { cancelled = true; };
  }, [supabase, selectedSession?.id]);

  // The three capture panels render into the same centre column, so two open at
  // once would stack on top of each other. One switch keeps them exclusive
  // instead of every opener remembering to close the others.
  function closeOtherPanels(keep) {
    if (keep !== 'import') setShowImport(false);
    if (keep !== 'record') setShowModal(false);
    if (keep !== 'paste')  setShowPaste(false);
  }

  function openPaste() {
    closeOtherPanels('paste');
    setSelectedSession(null);
    setShowPaste(true);
    setPasteTitle(''); setPasteText(''); setPasteError('');
  }

  function closePaste() {
    setShowPaste(false);
    setPasteTitle(''); setPasteText(''); setPasteError('');
  }

  // Create a session straight from pasted text. Goes through sessionsApi.save
  // like every other session, so the row is indistinguishable downstream —
  // Analyse, search and the speaker-turn renderer all work on it unchanged.
  // Not routed through saveSession(): that one is the recording flow's ending
  // (audio cleanup, mood pair, elapsed timer, delayed modal close), none of
  // which applies to pasted text.
  async function createFromPaste() {
    const text = pasteText.trim();
    if (!text || pasteSaving) return;
    if (!user) { setPasteError('Not signed in.'); return; }
    setPasteSaving(true); setPasteError('');
    try {
      const saved = await sessionsApi.save(supabase, {
        // Empty title → sessionTitle() derives one from created_at at display
        // time, same as an untitled recording.
        title: pasteTitle.trim() || null,
        transcript: text,
        duration: null, notes: null,
        mood_before: null, mood_after: null,
        kind: readLastKind(),
      });
      setSessions(list => [saved, ...list]);
      closePaste();
      // Opens on Summary, where Analyse is live because the transcript exists.
      selectSession(saved);
    } catch (err) {
      console.error('[Sessions] paste create:', err?.message, err?.code);
      setPasteError('Could not create the session: ' + (err?.message || 'unknown error'));
    } finally { setPasteSaving(false); }
  }

  // In single-column mode (<800px) the container needs to know which pane to
  // show. The centre is "occupied" not only by an open session but by the
  // recording / import / paste panels, which also live there — without those
  // the narrow layout would hide the recorder the moment it opened.
  const detailOpen = !!(selectedSession || showModal || showImport || showPaste);

  // Back out of the centre pane. Deliberately refuses while a recording or an
  // upload is in flight: closeModal() stops the recorder, and losing a session
  // to a mis-tap on "back" is exactly the failure this app has been fixing.
  const canGoBack = !isCapturing && !isTranscribing;
  function backToList() {
    if (!canGoBack) return;
    if (showPaste)       { closePaste();  return; }
    if (showImport)      { closeImport(); return; }
    if (showModal)       { closeModal(); return; }
    setSelectedSession(null);
  }

  // ── filtered sessions ─────────────────────────────────────────────────────────
  const filtered = sessions.filter(s => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (s.title || '').toLowerCase().includes(q)
      || (s.transcript || '').toLowerCase().includes(q)
      || (s.notes || '').toLowerCase().includes(q);
  });
  const grouped = groupSessions(filtered);
  // A label on every row says nothing to someone who only records therapy.
  const mixedKinds = new Set(sessions.map(kindOf)).size > 1;

  // ── recording ────────────────────────────────────────────────────────────────
  // Populate the microphone dropdown. Device labels are only exposed after mic
  // permission has been granted at least once (first recording), so they may show
  // as "Microphone N" until then.
  async function refreshMicDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMicDevices(devices.filter(d => d.kind === 'audioinput'));
    } catch { /* ignore — dropdown just stays empty */ }
  }

  // Asked before a recording or upload starts, not after: the server refuses
  // to transcribe for a blocked account, and finding that out after an hour of
  // recording is the worst moment to. Fresh on every click, so a plan bought in
  // another tab counts. Fails open — an unreadable allowance never stops a
  // session; the server's gate is still there.
  async function mayRecord() {
    const u = supabase ? await myUsage(supabase).catch(() => null) : null;
    if (u) setOnTrial(u.allowance?.source === 'trial');
    trialLeftRef.current = u?.allowance?.source === 'trial' && Number.isFinite(u.remaining) ? Math.max(0, u.remaining) : null;
    const start = mayStartRecording(u);
    if (!start.ok) { setLimitReason(start.reason); return false; }
    setLimitReason(null);
    return true;
  }

  // The allowance read takes a moment; the button says so, so a first click
  // does not look ignored and get a second one.
  async function openRecordGuarded(...args) {
    if (checkingRec) return;
    setCheckingRec(true);
    try { if (await mayRecord()) openRecordModal(...args); }
    finally { setCheckingRec(false); }
  }

  function openRecordModal(preMoodIntensity, title = '') {
    setShowModal(true);
    closeOtherPanels('record');
    setSpeechError('');
    setTranscript('');
    setRecNotes('');
    setRecTitle(title);
    setPrefilledTopics([]);
    setTopicsMarked(false);
    chunksRef.current = [];
    refreshMicDevices();
    // What the Next Session page always promised and never did: the topics you
    // collected during the week land in the notes for this session. Fetched
    // here rather than on page load — this is the only thing that needs them,
    // and most visits never record. prefillNotes refuses to overwrite anything
    // already typed, so a slow response cannot clobber the user mid-sentence.
    if (supabase) {
      topicsApi.list(supabase, { kind: readLastKind() })
        .then(list => {
          const pending = pendingTopics(list);
          if (!pending.length) return;
          setPrefilledTopics(pending);
          setRecNotes(current => prefillNotes(current, pending));
        })
        .catch(e => console.error('[Sessions] prefill topics:', e?.message));
    }
    // preMoodIntensity is set when navigating here from the Dashboard, which
    // already saved the "before" mood — skip re-asking/re-saving it here.
    if (typeof preMoodIntensity === 'number') {
      const idx = SESSION_MOODS.findIndex(m => m.intensity === preMoodIntensity);
      setPreRecordMoodIdx(idx >= 0 ? idx : null);
      setShowPreMood(false);
      startRecording();
    } else {
      setShowPreMood(true);
      setPreRecordMoodIdx(null);
    }
  }

  function closeModal() {
    if (isCapturing) stopRecording();
    clearInterval(timerRef.current);
    const heldSeconds = seconds; // read before the resets below zero it
    setShowModal(false); setIsCapturing(false); setIsPaused(false); setIsTranscribing(false); setIsReview(false);
    setSeconds(0); setTranscript(''); setRecNotes(''); setRecTitle(''); setSaved(false);
    setShowPreMood(false); setPreRecordMoodIdx(null);
    setPostRecordMoodIdx(null); setPostMoodSaved(false);
    setSpeechError(''); setSaveError(''); setConfirmDelete(false);
    setTranscribeFailed(false); setUploadProgress(0);
    chunksRef.current = [];
    // Closing the modal is NOT a discard. The audio is deleted in exactly two
    // places — a successful save (which clears it itself) and an explicit
    // Discard on the recovery banner. The old rule keyed on transcribeFailed,
    // so it destroyed every recording whose transcription had *succeeded*
    // without the session ever being saved.
    if (shouldClearHeldAudioOnClose({ saved })) {
      const savedId = pendingAudioRef.current?.id;
      pendingAudioRef.current = null;
      fullAudioRef.current = null;
      forgetPendingJob();
      clearPendingRecording(savedId);
      return;
    }
    // Still holding audio — hand it straight to the recovery banner. The mount
    // effect only looks in IndexedDB once, so without this the recording would
    // stay hidden until the next page load.
    const held = pendingAudioRef.current;
    pendingAudioRef.current = null;
    if (held?.blob) {
      // Re-read it from IndexedDB so the banner knows whether the transcript
      // was kept; fall back to what is in memory if the store is unavailable.
      const fallback = { ...held, seconds: heldSeconds };
      (held.id ? loadPendingRecording(held.id) : Promise.resolve(null))
        .then(rec => addRecovered(rec || fallback));
    }
  }

  async function startAfterPreMood() {
    if (preRecordMoodIdx !== null && user) {
      try { await emotionsApi.save(supabase, { category: 'Session', emotion_name: 'Before', intensity: SESSION_MOODS[preRecordMoodIdx].intensity, session_tag: 'before' }); }
      catch(e) { console.error('[Sessions] pre-mood:', e?.message); }
    }
    setShowPreMood(false);
    startRecording();
  }

  // Write the chunks captured since the last write. With 1-second chunks,
  // every LIVE_FLUSH_CHUNKS seconds — at most that much is lost if the tab dies.
  // Seconds are counted from chunks, which stop while paused, like the timer.
  function flushLive(live = liveRef.current) {
    if (!live?.idPromise || live.queue.length === 0) return live?.chain;
    const parts = live.queue.splice(0);
    const seq = ++live.seq;
    const seconds = chunksRef.current.length;
    live.chain = live.chain
      .then(() => live.idPromise)
      .then(id => (id ? appendLiveChunks(id, parts, { seq, seconds, mimeType: live.mimeType }) : false))
      .catch(e => console.warn('[Recording] live write failed:', e?.message));
    return live.chain;
  }

  // Hiding the tab is often the last chance to write: a closed lid, a switched
  // app or a tab about to be discarded. Write what is queued right away.
  useEffect(() => {
    const onHidden = () => { if (document.visibilityState === 'hidden') flushLive(); };
    const onPageHide = () => flushLive();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A trial job's audio is kept by the server. If the recording ran past the
  // free minutes it is attached to the session for a full transcript later;
  // otherwise it is not needed and goes now (session audio is health data).
  function settleKeptAudio(data, cut, path) {
    if (!data?.audioKept || !path) return;
    if (cut) { fullAudioRef.current = path; return; }
    fetch('/api/audio', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) }).catch(() => {});
  }

  async function startRecording() {
    // Re-entry guard, set synchronously BEFORE any await. A second call during
    // the getUserMedia await (Strict Mode / double-fired handler) would otherwise
    // stack a second MediaRecorder + AudioContext + interval on the shared refs —
    // interleaving two bitstreams into one blob (garbled audio) and running two
    // timers (erratic counter). mediaRef.current is set post-await, too late to
    // guard on its own.
    if (startGuardRef.current || mediaRef.current) return;
    startGuardRef.current = true;
    setSpeechError(''); setTranscript('');
    chunksRef.current = [];

    let stream;
    mixRef.current?.stop(); mixRef.current = null; // never inherit a previous session's mixer
    setAwaitingAccess(true);
    try {
      if (captureSource === 'online') {
        // An online session: the call's tab (the other person) and the mic
        // (you), mixed. With headphones neither alone has both voices. Chrome
        // needs video:true to offer "Share tab audio"; the video is dropped.
        // selfBrowserSurface: Kevi's own tab is never the call, so it is not
        // offered. systemAudio: a call in the Zoom or Teams app is not a tab;
        // "Entire screen" with system audio picks it up where Chrome can.
        const display = await navigator.mediaDevices.getDisplayMedia({
          video: true, audio: true, selfBrowserSurface: 'exclude', systemAudio: 'include', surfaceSwitching: 'include',
        });
        const tabTracks = display.getAudioTracks();
        display.getVideoTracks().forEach(t => t.stop());
        if (tabTracks.length === 0) {
          display.getTracks().forEach(t => t.stop());
          setSpeechError('The call\u2019s sound was not shared \u2014 choose the tab with the call and tick \u201cShare tab audio\u201d. For a call in the Zoom or Teams app, choose \u201cEntire screen\u201d and turn on \u201cShare system audio\u201d.');
          setAwaitingAccess(false);
          startGuardRef.current = false; return;
        }
        let mic;
        try {
          // Echo cancellation ON here, unlike in the room: with speakers instead
          // of headphones the mic would otherwise record the call a second time.
          const audio = { echoCancellation: true, noiseSuppression: false, autoGainControl: true };
          if (selectedMicId) audio.deviceId = { exact: selectedMicId };
          mic = await navigator.mediaDevices.getUserMedia({ audio });
          // With no mic chosen, the system default is often the Bluetooth
          // headset, whose mic records next to nothing in the browser (a test
          // held only hiss). The headphones are for listening; take the voice
          // from the computer's own mic. Labels are readable only now.
          if (!selectedMicId && HEADSET_RE.test(mic.getAudioTracks()[0]?.label || '')) {
            const builtIn = (await navigator.mediaDevices.enumerateDevices())
              .find(d => d.kind === 'audioinput' && d.deviceId !== 'default' && BUILT_IN_RE.test(d.label));
            if (builtIn) {
              const better = await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: builtIn.deviceId } } }).catch(() => null);
              if (better) { mic.getTracks().forEach(t => t.stop()); mic = better; }
            }
          }
        } catch {
          tabTracks.forEach(t => t.stop());
          setSpeechError('Microphone access was denied, so your own voice would not be recorded. Allow the microphone for this site, then try again.');
          setAwaitingAccess(false);
          startGuardRef.current = false; return;
        }
        const mix = mixAudioStreams([new MediaStream(tabTracks), mic]);
        mixRef.current = { ...mix, tabTracks, micTracks: mic.getAudioTracks() };
        stream = mix.stream;
      } else {
        // Microphone. echoCancellation/noiseSuppression OFF (Chrome's AEC distorted
        // the built-in mic to noise; NS gated quiet speech); autoGainControl ON to
        // lift the quiet far-field signal. deviceId pins the chosen mic when set.
        const audio = { noiseSuppression: false, autoGainControl: true, echoCancellation: false };
        if (selectedMicId) audio.deviceId = { exact: selectedMicId };
        stream = await navigator.mediaDevices.getUserMedia({ audio });
      }
    }
    catch {
      setAwaitingAccess(false);
      setSpeechError(captureSource === 'online'
        ? 'Sharing the call\u2019s tab was cancelled or denied. Choose the tab with the call and tick \u201cShare tab audio\u201d.'
        : 'Microphone access was denied. Allow the microphone for this site in your browser\u2019s address bar or settings, then try again.');
      startGuardRef.current = false; return;
    }
    setAwaitingAccess(false);
    refreshMicDevices(); // permission is now granted → device labels are available

    const mimeType = getSupportedMimeType();
    const mr = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: SPEECH_BITS_PER_SECOND,
    });
    mediaRef.current = mr;
    // Open the live record before the first chunk can arrive. Not awaited: a
    // slow or blocked IndexedDB must not delay or stop the recording itself.
    const live = { id: null, queue: [], seq: 0, chain: Promise.resolve(), mimeType: mr.mimeType || mimeType || 'audio/webm' };
    live.idPromise = startLiveRecording({ mimeType: live.mimeType, recordedAt: Date.now() })
      .then(id => { live.id = id; return id; });
    liveRef.current = live;
    mr.ondataavailable = (e) => {
      if (e.data.size === 0) return;
      chunksRef.current.push(e.data);
      live.queue.push(e.data);
      if (live.queue.length >= LIVE_FLUSH_CHUNKS) flushLive(live);
    };
    // The browser can end a recording on its own: an error, or the microphone
    // (or shared tab) going away. Stop through the normal path, so what was
    // recorded is held and transcribed rather than left in a dead recorder.
    const stopOnItsOwn = (note) => {
      if (mediaRef.current !== mr) return; // already stopped by us
      stopNoteRef.current = note;
      stopRecordingRef.current?.();
    };
    mr.onerror = (e) => stopOnItsOwn(
      `Recording stopped because of an error (${e?.error?.message || 'unknown'}). Everything recorded until then was kept.`);
    // Listen on the real sources: for an online session that is the call's tab
    // and the mic behind the mixer, whose own output track never ends by itself.
    const TAB_ENDED = 'Sharing the call\u2019s tab ended, so recording stopped. Everything recorded until then was kept. (This happens if sharing is stopped in Chrome, the shared tab is closed, or the computer locks or sleeps.)';
    const MIC_ENDED = 'The microphone was disconnected, so recording stopped. Everything recorded until then was kept.';
    const tabTracks = mixRef.current?.tabTracks ?? [];
    const micTracks = mixRef.current ? mixRef.current.micTracks : stream.getAudioTracks();
    tabTracks.forEach(t => t.addEventListener('ended', () => stopOnItsOwn(TAB_ENDED)));
    micTracks.forEach(t => t.addEventListener('ended', () => stopOnItsOwn(MIC_ENDED)));
    setConfirmStop(false);
    mr.start(1000);
    setIsCapturing(true); setIsPaused(false); setSeconds(0);
    clearInterval(timerRef.current); // defensive: never leave a stale interval running
    timerRef.current = setInterval(() => setSeconds(s => s + 1), 1000);
    startGuardRef.current = false; // setup complete — mediaRef.current now guards re-entry
  }

  // Pause/resume the live recording. MediaRecorder.pause()/resume() keeps a single
  // continuous file — chunks before and after the pause concatenate into one blob,
  // so AssemblyAI still gets one uninterrupted stream. The timer freezes (doesn't
  // reset) so elapsed time reflects only recorded audio.
  function pauseRecording() {
    if (!mediaRef.current || mediaRef.current.state !== 'recording') return;
    mediaRef.current.pause();
    clearInterval(timerRef.current);
    setIsPaused(true);
  }

  function resumeRecording() {
    if (!mediaRef.current || mediaRef.current.state !== 'paused') return;
    mediaRef.current.resume();
    clearInterval(timerRef.current);
    timerRef.current = setInterval(() => setSeconds(s => s + 1), 1000);
    setIsPaused(false);
  }

  // Stop, unless it is very early: then ask first (see SHORT_STOP_SECONDS).
  function requestStop() {
    if (needsStopConfirmation(seconds, { alreadyConfirmed: confirmStop })) { setConfirmStop(true); return; }
    setConfirmStop(false);
    stopRecording();
  }

  async function stopRecording() {
    clearInterval(timerRef.current);
    setIsCapturing(false); setIsPaused(false); setConfirmStop(false);
    // Take the recorder off the ref first: a second stop (Stop pressed as the
    // mic drops) must find nothing to do rather than process it twice.
    const mr = mediaRef.current;
    if (!mr) return;
    mediaRef.current = null;

    // Safe on a recorder the browser already stopped — see stopRecorder.
    await stopRecorder(mr);
    mr.stream.getTracks().forEach(t => t.stop());
    mixRef.current?.stop(); mixRef.current = null;

    const mimeType = mr.mimeType || 'audio/webm';
    const chunks = chunksRef.current.slice();
    // A stop from a listener runs a copy of this function from when recording
    // started, whose `seconds` is stale; one-second chunks count it too.
    const elapsed = Math.max(seconds, chunks.length);
    setSeconds(elapsed);
    // Let the last live writes land before the live record is replaced.
    const live = liveRef.current;
    liveRef.current = { id: null, idPromise: null, queue: [], seq: 0, chain: Promise.resolve(), mimeType: '' };
    live.queue = [];
    const liveId = live.idPromise ? await live.chain.then(() => live.idPromise).catch(() => null) : null;
    const audioBlob = new Blob(chunks, { type: mimeType });
    console.log('[Recording] mimeType:', mimeType, 'chunks:', chunks.length, 'size:', audioBlob.size, 'bytes');

    if (audioBlob.size < 1000) {
      clearPendingRecording(liveId); // nothing worth offering back
      setSpeechError(`Recording too short (${chunks.length} chunks, ${audioBlob.size} bytes).`);
      setIsReview(true); return;
    }

    // Measure the loudest ~1s window of the recorded audio, so the silence
    // guard can run off it. This only *reads* the blob — by the time it runs,
    // finishRecording has already put the recording safely on disk.
    async function measureLoudestWindow(blob) {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      try {
        const decoded = await ac.decodeAudioData(await blob.arrayBuffer());
        const ch = decoded.getChannelData(0);
        const win = Math.max(1, Math.floor(decoded.sampleRate)); // ~1s window
        let loudestWindowRms = 0, peak = 0;
        for (let start = 0; start < ch.length; start += win) {
          const end = Math.min(start + win, ch.length);
          let sumSq = 0;
          for (let i = start; i < end; i++) { const a = Math.abs(ch[i]); sumSq += a * a; if (a > peak) peak = a; }
          const wRms = Math.sqrt(sumSq / (end - start));
          if (wRms > loudestWindowRms) loudestWindowRms = wRms;
        }
        return { loudestWindowRms, peak };
      } finally { ac.close(); }
    }

    // The order below is the whole point, so it lives in one tested place:
    // the audio is held — in memory AND on disk — before anything is allowed to
    // judge or reject it. The silence guard used to return before the save, so
    // a recording it misjudged (a quiet mic, not a silent room) was destroyed
    // with no recovery banner to offer it back. The 91-minute session was lost
    // the same way, to an upload error on a blob that lived only in a ref.
    const { outcome } = await finishRecording(
      { blob: audioBlob, mimeType, seconds: elapsed },
      {
        hold: async (rec) => {
          const recordedAt = Date.now() - (rec.seconds || 0) * 1000;
          pendingAudioRef.current = { blob: rec.blob, mimeType: rec.mimeType, recordedAt };
          // Its own record, never one of an earlier session still waiting to
          // be saved: the live record this recording was written into, now
          // replaced by the whole file — or, if that never opened, a new one.
          const id = (liveId && await finalizeLiveRecording(liveId, rec))
            || await savePendingRecording({ ...rec, recordedAt });
          if (!id) throw new Error('savePendingRecording failed');
          if (pendingAudioRef.current?.blob === rec.blob) pendingAudioRef.current.id = id;
        },
        measure: measureLoudestWindow,
        transcribe: transcribePending,
      },
    );

    if (outcome === 'silent') {
      setTranscript('');
      setSpeechError('No speech detected — the recording was silent. You can type manually.');
      setIsReview(true);
    }
    // Stopped on its own: say why, once the recording is safe.
    if (stopNoteRef.current) {
      const note = stopNoteRef.current;
      stopNoteRef.current = '';
      setSpeechError(prev => (prev ? `${note} ${prev}` : note));
    }
  }
  stopRecordingRef.current = stopRecording;

  // Upload the held recording and transcribe it. Split out of stopRecording so
  // Retry re-runs exactly this path — no re-recording, no second code path.
  //
  // Two phases now: the upload creates a job and returns immediately, then we
  // poll for the result. The route can no longer hold the request open for the
  // whole transcription — no serverless platform allows that for a 90-minute
  // recording — and a dropped poll no longer kills the job.
  // Upload audio straight into Supabase Storage, then start the job from its
  // path. The audio used to be POSTed through our API route, which Vercel
  // rejects above 4.5 MB — a few minutes of speech. If starting the job fails
  // the orphaned file is removed; once a job exists, the status route deletes
  // it when the job settles.
  async function uploadAndStartTranscription(endpoint, body, { ext, mimeType, filename, onProgress }) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new TranscribeError('Not signed in.');
    const path = newAudioPath(session.user.id, ext);
    await uploadToStorage({
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
      anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      accessToken: session.access_token,
      bucket: AUDIO_BUCKET, path, body,
      contentType: storageContentType(mimeType, ext),
      onProgress,
    });
    try {
      const { job_id } = await startTranscription(endpoint, { path, filename });
      return { job_id, path };
    } catch (err) {
      supabase.storage.from(AUDIO_BUCKET).remove([path])
        .catch(e => console.error('[transcribe] remove orphaned audio:', e?.message));
      throw err;
    }
  }

  async function transcribePending() {
    const pending = pendingAudioRef.current;
    if (!pending) return;
    const { blob, mimeType } = pending;
    console.log('[transcribe] blob size:', blob.size, 'bytes, mimeType:', mimeType,
      `(${(blob.size / 1024 / 1024).toFixed(1)} MB)`);

    setSpeechError(''); setTranscribeFailed(false); setUploadProgress(0);
    setIsTranscribing(true);
    try {
      const ext = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm';
      const { job_id, path } = await uploadAndStartTranscription('/api/transcribe', blob, {
        ext, mimeType,
        filename: `recording.${ext}`,
        onProgress: setUploadProgress,
      });
      setUploadProgress(100); // upload done — the wait is now server-side
      // The upload is the expensive half. Remember the job so a reload rejoins
      // this same transcription instead of re-uploading the recording.
      rememberPendingJob(job_id, { audioPath: path, recordingId: pending.id });
      const data = await pollTranscript(job_id, { audioPath: path });
      // The server already strips hallucination boilerplate (per-utterance when
      // the audio is diarized), so use its text verbatim — re-stripping here
      // would collapse the "Speaker A:" block separators into one paragraph.
      // A trial job cut at the end of the free minutes: say so at the end of
      // the text itself, so the saved session carries the reason.
      const cut = data.cutShort || recordingWasCut(Math.max(seconds, chunksRef.current.length), data.cutAtSeconds);
      settleKeptAudio(data, cut, path);
      const finalText = data.text && cut && data.cutAtSeconds
        ? `${data.text}\n\n${cutNote(data.cutAtSeconds)}`
        : (data.text || '');
      forgetPendingJob(); // settled — nothing left to rejoin
      // Hold the text BEFORE showing it. A 99-minute transcript was lost this
      // way: it sat on screen waiting for "Save Session", the tab went away,
      // and the only copy went with it — after AssemblyAI had billed for it.
      await savePendingTranscript(pending.id, finalText);
      if (!finalText) await markPendingNoSpeech(pending.id);
      forgetTranscriptAtProvider(job_id); // the text is safe on this device now
      setTranscript(finalText);
      if (!finalText) setSpeechError('No speech detected in the recording.');
      else if (cut) setSpeechError('Your free minutes ran out during this recording, so the transcript stops there. Choose a plan on the Billing page to transcribe whole sessions.');
    } catch (err) {
      console.error('[transcribe]', err);
      // The job is done for either way; the audio stays in IndexedDB so the
      // recovery banner can still offer a fresh attempt.
      forgetPendingJob();
      setTranscribeFailed(true);
      setSpeechError('Could not transcribe: ' + err.message);
      setTranscript('');
    } finally {
      setIsTranscribing(false); setIsReview(true); setUploadProgress(0);
    }
  }

  async function savePostMood() {
    if (postRecordMoodIdx === null) return;
    if (!user) { setPostMoodSaved(true); return; }
    setSavingMood(true);
    try { await emotionsApi.save(supabase, { category: 'Session', emotion_name: 'After', intensity: SESSION_MOODS[postRecordMoodIdx].intensity, session_tag: 'after' }); setPostMoodSaved(true); }
    catch(e) { console.error('[Sessions] post-mood:', e?.message); }
    finally { setSavingMood(false); }
  }

  // ── Import audio (upload a recording → transcribe → session) ──────────────────
  // A free trial records live; uploading files is for paid plans (the server
  // refuses it too — this only says so before the file picker opens).
  async function pickImportFile() {
    const u = supabase ? await myUsage(supabase).catch(() => null) : null;
    if (u?.status === 'blocked') { setLimitReason(u.reason || 'limit'); return; }
    if (u) setOnTrial(u.allowance?.source === 'trial');
    if (u?.allowance?.source === 'trial') { setLimitReason('trial_import'); return; }
    setLimitReason(null);
    importInputRef.current?.click();
  }

  async function handleImportFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-selecting the same file later
    if (!file) return;
    closeOtherPanels('import');
    setSelectedSession(null);
    setShowImport(true); setImportFileName(file.name); setImportError('');
    setImportProgress(0); setImportStage('uploading');

    // Check type and size HERE, not just on the server: a 3 GB mp4 would spend
    // minutes uploading before the server could tell us it is unusable.
    const ext = extOf(file.name);
    if (!ALLOWED_EXT.includes(ext)) {
      setImportError(unsupportedTypeMessage(ext)); setImportStage('error'); return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setImportError(tooLargeMessage(file.size, ext)); setImportStage('error'); return;
    }

    try {
      // The file goes straight into Supabase Storage; the server only gets its
      // path and name, validates the extension and creates the job. The
      // "processing" stage is the polling that follows, sharing
      // /api/transcribe/status with the live recording flow.
      const { job_id, path } = await uploadAndStartTranscription('/api/transcribe-file', file, {
        ext, mimeType: file.type,
        filename: file.name,
        onProgress: setImportProgress,
      });
      setImportProgress(100);
      setImportStage('processing');
      const data = await pollTranscript(job_id, { audioPath: path });

      const saved = await sessionsApi.save(supabase, { transcript: data.text || '', title: null, kind: readLastKind() });
      forgetTranscriptAtProvider(job_id); // saved in the session row
      setSessions(list => [saved, ...list]);
      setImportStage('done');
      setSelectedSession(saved);
    } catch (err) {
      setImportError(err.message); setImportStage('error');
    }
  }

  function closeImport() {
    setShowImport(false); setImportStage(''); setImportFileName(''); setImportError(''); setImportProgress(0);
  }

  // A transcription that was still running when the page was reloaded: the job
  // lives on AssemblyAI regardless of this tab, so rejoin it rather than making
  // the user upload a 90-minute recording a second time. On failure we fall
  // through to the recovery banner below — the audio is still in IndexedDB.
  useEffect(() => {
    const jobId = loadPendingJob();
    if (!jobId) return;
    const resumedAudioPath = loadPendingAudioPath();
    const resumedRecordingId = loadPendingRecordingId();
    let cancelled = false;
    (async () => {
      setShowImport(false); setSelectedSession(null);
      setShowModal(true); setIsTranscribing(true); setIsReview(false);
      setSaved(false); setSpeechError(''); setTranscript('');
      try {
        const data = await pollTranscript(jobId, { isCancelled: () => cancelled, audioPath: resumedAudioPath });
        if (cancelled) return;
        forgetPendingJob();
        const heldRec = await loadPendingRecording(resumedRecordingId).catch(() => null);
        const resumedCut = data.cutShort || recordingWasCut(heldRec?.seconds, data.cutAtSeconds);
        settleKeptAudio(data, resumedCut, resumedAudioPath);
        const finalText = data.text && resumedCut && data.cutAtSeconds ? `${data.text}\n\n${cutNote(data.cutAtSeconds)}` : (data.text || '');
        await savePendingTranscript(resumedRecordingId, finalText);
        forgetTranscriptAtProvider(jobId);
        if (!finalText) await markPendingNoSpeech(resumedRecordingId);
        setTranscript(finalText);
        if (!finalText) setSpeechError('No speech detected in the recording.');
        // Re-adopt the held audio so Retry and Save behave as if we never left.
        const rec = await loadPendingRecording(resumedRecordingId);
        if (rec && !cancelled) {
          pendingAudioRef.current = { id: rec.id, blob: rec.blob, mimeType: rec.mimeType || 'audio/webm', recordedAt: rec.recordedAt };
          setSeconds(rec.seconds || 0);
        }
      } catch (err) {
        if (cancelled) return;
        console.error('[transcribe] resume:', err?.message);
        forgetPendingJob();
        setTranscribeFailed(true);
        setSpeechError('Could not resume transcription: ' + err.message);
      } finally {
        if (!cancelled) { setIsTranscribing(false); setIsReview(true); }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A recording left behind by a failed transcription — or by a reload/crash mid
  // flow — is offered back instead of silently rotting in IndexedDB. Skipped
  // while a resumed job is still being polled, so the two can't both claim it.
  useEffect(() => {
    const busyId = loadPendingJob() ? loadPendingRecordingId() : null;
    loadPendingRecordings().then(list => setRecovered(list.filter(r => r.id !== busyId)));
  }, []);

  function addRecovered(rec) {
    if (!rec?.blob) return;
    setRecovered(list => (rec.id && list.some(r => r.id === rec.id)) ? list : [rec, ...list]);
  }

  function resumeRecovered(rec) {
    if (!rec) return;
    pendingAudioRef.current = {
      id: rec.id, blob: rec.blob, mimeType: rec.mimeType || 'audio/webm',
      recordedAt: rec.recordedAt, fromRecovery: true,
    };
    setSeconds(rec.seconds || 0);
    const heldText = typeof rec.transcript === 'string' ? rec.transcript : '';
    setRecovered(list => list.filter(r => r !== rec));
    setShowModal(true); setIsReview(true); setSaved(false); setRecNotes('');
    // This recording was already transcribed once and the text was kept, so
    // hand it back rather than paying AssemblyAI for the same audio twice.
    // Only a recording with no text goes back for transcription.
    setTranscript(heldText);
    if (!heldText) transcribePending();
  }

  // Delete from Review: the one way out of the modal that really throws the
  // recording away, so it asks first. Closing ("Later") keeps it on a banner.
  async function deleteReviewedRecording() {
    const held = pendingAudioRef.current;
    pendingAudioRef.current = null;
    setConfirmDelete(false);
    if (held?.id) {
      if (loadPendingRecordingId() === held.id) forgetPendingJob();
      await clearPendingRecording(held.id);
    }
    closeModal();
  }

  async function discardRecovered(rec) {
    setRecovered(list => list.filter(r => r !== rec));
    if (pendingAudioRef.current?.id === rec.id) pendingAudioRef.current = null;
    if (loadPendingRecordingId() === rec.id) forgetPendingJob();
    await clearPendingRecording(rec.id);
  }

  async function saveSession() {
    if (!user) { setSaveError('Not signed in.'); return; }
    setSaving(true); setSaveError('');
    try {
      console.log('[Sessions] saving, transcript length:', transcript?.length);
      const result = await sessionsApi.save(supabase, {
        // The Dashboard's session-name field used to be discarded entirely — it
        // was never passed through to this page. Fall back to the old
        // notes-derived title, then to null (sessionTitle derives one from
        // created_at at display time).
        title:    recTitle.trim() || recNotes.slice(0, 60) || null,
        transcript, notes: recNotes, duration: seconds,
        mood_before: preRecordMoodIdx  !== null ? SESSION_MOODS[preRecordMoodIdx].intensity  : null,
        mood_after:  postRecordMoodIdx !== null ? SESSION_MOODS[postRecordMoodIdx].intensity : null,
        kind: readLastKind(),
        full_audio_path: fullAudioRef.current,
        // Saved from a recovery banner: date it when it was recorded, not
        // when someone finally pressed Save — that can be a week later.
        created_at: pendingAudioRef.current?.fromRecovery ? pendingAudioRef.current.recordedAt : null,
      });
      setSessions(s => [result, ...s].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)));
      setSaved(true);
      // The session just happened, so the topics ticked off before it have been
      // raised. File them away: the Dashboard block is the shortlist for the
      // NEXT session, and left alone it silently accumulates every session's
      // history. Archived, never deleted — they are the record of what was
      // actually discussed. Unticked topics carry over untouched.
      try {
        const archived = await topicsApi.archiveDiscussed(supabase, { kind: kindOf(result) });
        console.log('[Sessions] archived discussed topics:', archived.length);
      } catch (e) {
        // A failed archive must not turn a saved session into an error.
        console.error('[Sessions] archive topics:', e?.message);
      }
      // The transcript is safely in the database — this recording's audio copy
      // can go now. Any other held recording stays where it is.
      const savedId = pendingAudioRef.current?.id;
      pendingAudioRef.current = null;
      if (savedId) setRecovered(list => list.filter(r => r.id !== savedId));
      forgetPendingJob();
      clearPendingRecording(savedId);
      setTimeout(() => { closeModal(); setSelectedSession(result); }, 1500);
    } catch (err) {
      console.error('[Sessions] save error:', err?.message, err?.code);
      setSaveError('Failed to save: ' + (err?.message || 'unknown'));
    } finally { setSaving(false); }
  }

  // ── transcribe the whole of a cut trial session ──────────────────────────────
  // Its audio was kept (full_audio_path). With a plan, transcribe it again
  // without a cut; the status route deletes the audio once the job settles.
  async function transcribeWhole() {
    const s = selectedSession;
    if (!s?.full_audio_path || fullTx === 'running') return;
    setFullTxMsg('');
    const u = supabase ? await myUsage(supabase).catch(() => null) : null;
    if (!u || u.allowance?.source === 'trial' || u.allowance?.source === 'none') {
      setLimitReason('trial_used'); setFullTx('idle');
      setFullTxMsg('Choose a plan on the Billing page first — then come back and press this again.');
      return;
    }
    setFullTx('running');
    try {
      const { job_id } = await startTranscription('/api/transcribe', { path: s.full_audio_path });
      const data = await pollTranscript(job_id, { audioPath: s.full_audio_path });
      const text = data.text || '';
      if (!text) throw new Error('No speech came back from the full recording.');
      const updated = await sessionsApi.update(supabase, s.id, { transcript: text, full_audio_path: null, full_audio_kept_at: null });
      forgetTranscriptAtProvider(job_id);
      setSelectedSession(updated);
      setSessions(list => list.map(x => (x.id === updated.id ? updated : x)));
      setTranscriptDraft(text);
      setFullTx('idle');
      setFullTxMsg('Done — the whole session is transcribed. Run Re-analyze to update the summary.');
    } catch (e) {
      console.error('[Sessions] full transcript:', e?.message);
      setFullTx('error');
      setFullTxMsg(`Could not transcribe the whole session: ${e?.message || 'unknown error'}. Your audio is still kept — try again.`);
    }
  }

  // ── analyse session ──────────────────────────────────────────────────────────
  async function analyseSession() {
    if (!selectedSession || analysing) return;
    setAnalysing(true); setAnalyseError('');
    try {
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript: stripSpeakerMarkers(selectedSession.transcript),
          notes: selectedSession.notes,
          session_id: selectedSession.id,
          kind: kindOf(selectedSession),
          // Only meaningful for coaching; the route ignores it for therapy.
          previous_goals: kindOf(selectedSession) === 'coaching' ? previousGoals(sessions, selectedSession) : [],
        }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      // Save to Supabase
      const updated = await sessionsApi.update(supabase, selectedSession.id, { ai_analysis: JSON.stringify(data.analysis) });
      const withAI = { ...selectedSession, ai_analysis: JSON.stringify(data.analysis) };
      setSelectedSession(withAI);
      setSessions(list => list.map(s => s.id === selectedSession.id ? { ...s, ai_analysis: JSON.stringify(data.analysis) } : s));

      // Each suggested practice becomes its own homework row. Re-analysing is
      // normal — a transcript gets corrected, the model improves — so the set is
      // reconciled rather than appended: nothing duplicates, stale suggestions
      // go, and anything already ticked off stays as a record of the work done.
      try {
        const tasks    = proposedTasks(data.analysis);
        const existing = await homeworkApi.listForSession(supabase, selectedSession.id);
        const { toInsert, toDelete } = reconcileHomework(existing, tasks);

        await Promise.all(toDelete.map(id => homeworkApi.delete(supabase, id)));
        for (const t of toInsert) {
          await homeworkApi.save(supabase, {
            title:       t.task,
            // sessionTitle(), not .title: an untitled session derives its name
            // from created_at at display time, so reading the raw column gives
            // the badge nothing to show.
            description: describeTask(t, sessionTitle(selectedSession)),
            session_id:  selectedSession.id,
            due_date:    null,
          });
        }
      } catch (e) { console.error('[Sessions] auto-homework:', e?.message); }

      // "for_next_session" is the analysis naming the threads left hanging —
      // which is exactly what the Dashboard's topic list is for. They go in
      // marked as the model's, and are reconciled per session on a re-run so a
      // second Analyse replaces them rather than adding another set.
      try {
        const proposed = aiTopics(data.analysis);
        const existing = await topicsApi.listForSession(supabase, selectedSession.id);
        const { toInsert, toDelete } = reconcileTopics(existing, proposed);

        await Promise.all(toDelete.map(id => topicsApi.delete(supabase, id)));
        const saved = [];
        for (const text of toInsert) {
          saved.push(await topicsApi.save(supabase, text, { source: 'ai', session_id: selectedSession.id, kind: kindOf(selectedSession) }));
        }
        // Says whether the row came back marked. Without migration 018 the
        // column is dropped on insert and the topic saves as 'manual' — which
        // looks identical in the list, so the log is the only place the
        // difference shows.
        console.log('[Sessions] auto-topics:', {
          proposed: proposed.length, existing: existing.length,
          inserted: saved.length, deleted: toDelete.length,
          savedAs: saved.map(t => t.source),
        });
      } catch (e) { console.error('[Sessions] auto-topics failed:', e?.message); }
    } catch (err) {
      console.error('[analyse]', err);
      setAnalyseError(err.message);
    } finally { setAnalysing(false); }
  }

  async function changeKind(kind) {
    const next = normalizeKind(kind);
    if (!selectedSession || kindOf(selectedSession) === next) return;
    const id = selectedSession.id;
    setKindError('');
    try {
      await sessionsApi.update(supabase, id, { kind: next });
      // The user may have selected another session while this request was in
      // flight — only apply the change if it's still the one selected.
      setSelectedSession(s => (s?.id === id ? { ...s, kind: next } : s));
      setSessions(list => list.map(s => (s.id === id ? { ...s, kind: next } : s)));
    } catch (e) {
      console.error('[Sessions] change kind:', e?.message);
      setKindError('Could not change the session type: ' + (e?.message || 'unknown error'));
    }
  }

  async function markTopicsDiscussed() {
    if (markingTopics || !prefilledTopics.length) return;
    setMarkingTopics(true);
    try {
      // Archive rather than merely check. A checked-but-unarchived topic is
      // visible in neither list now that finished topics live only in the
      // archive, so marking one discussed has to file it away in the same move.
      await Promise.all(prefilledTopics.map(t => topicsApi.archive(supabase, t.id)));
      setTopicsMarked(true);
    } catch (e) {
      console.error('[Sessions] mark topics:', e?.message);
    } finally { setMarkingTopics(false); }
  }

  // ── notes save ───────────────────────────────────────────────────────────────
  async function saveNotes() {
    if (!selectedSession || !user) return;
    setSavingNotes(true);
    try {
      await sessionsApi.update(supabase, selectedSession.id, { notes: sessionNotes });
      setSelectedSession(s => ({ ...s, notes: sessionNotes }));
      setSessions(list => list.map(s => s.id === selectedSession.id ? { ...s, notes: sessionNotes } : s));
    } catch(e) { console.error('[Sessions] notes save:', e?.message); }
    finally { setSavingNotes(false); }
  }

  // ── transcript: manual entry / editing ───────────────────────────────────────
  // Writes straight to sessions.transcript, so a hand-typed transcript is
  // indistinguishable downstream from a transcribed one — Analyse, search and
  // the speaker-turn renderer all just work on it.
  async function saveTranscript() {
    if (!selectedSession || !user) return;
    setSavingTranscript(true); setTranscriptError('');
    try {
      const text = transcriptDraft.trim();
      const value = text || null; // empty → NULL, matching how sessions are saved
      await sessionsApi.update(supabase, selectedSession.id, { transcript: value });
      setSelectedSession(s => ({ ...s, transcript: value }));
      setSessions(list => list.map(s => s.id === selectedSession.id ? { ...s, transcript: value } : s));
      setEditingTranscript(false);
    } catch (e) {
      console.error('[Sessions] transcript save:', e?.message);
      setTranscriptError('Could not save: ' + (e?.message || 'unknown'));
    } finally { setSavingTranscript(false); }
  }

  function startEditTranscript() {
    setTranscriptDraft(selectedSession?.transcript || '');
    setTranscriptError('');
    setEditingTranscript(true);
  }

  function cancelEditTranscript() {
    setTranscriptDraft(selectedSession?.transcript || '');
    setTranscriptError('');
    setEditingTranscript(false);
  }

  // ── delete session ───────────────────────────────────────────────────────────
  async function deleteSession(s) {
    if (!confirm(`Delete "${s.title || 'this session'}"?`)) return;
    try {
      await sessionsApi.delete(supabase, s.id);
      setSessions(list => list.filter(x => x.id !== s.id));
      if (selectedSession?.id === s.id) setSelectedSession(null);
    } catch (err) {
      console.error('[Sessions] delete error:', err?.message, err?.code);
      alert('Failed to delete: ' + (err?.message || 'unknown error'));
    }
  }

  // ── AI chat ──────────────────────────────────────────────────────────────────

  // The open session answers questions about itself; the rest of the history
  // is a compact summary of every session plus the emotion log, sent with every
  // message so "what was the 28 October session about" or "what keeps coming
  // up" work from here too. Specific conversations are found with the
  // transcript search the chat route offers the model. Emotions are fetched per
  // message: this is the only thing on the page that needs them.
  async function historyBlock() {
    try {
      const emotionLog = await emotionsApi.list(supabase).catch(() => []);
      return historyContextBlock(sessions, emotionLog);
    } catch (e) {
      console.error('[Sessions] history context:', e?.message);
      return '';
    }
  }

  async function sendChat(text, preset) {
    const msg = (text || chatInput).trim();
    if (!msg || chatLoading) return;
    setChatInput('');
    const next = [...chatMessages, { role: 'user', content: msg }];
    setChatMessages(next);
    setChatLoading(true);
    try {
      const includeCtx = attachContext && selectedSession?.transcript;
      const langRule = sessionLang === 'ru' ? ' Always respond in Russian.' : ' Always respond in English.';
      // A preset sets the directive for this turn and every turn after it.
      const directive = preset ? preset.directive[sessionLang] : chatDirective;
      if (preset && directive !== chatDirective) setChatDirective(directive);
      const history = await historyBlock();
      const systemPrompt = [
        selectedSession
          ? sessionChatIntro({
              kind: kindOf(selectedSession),
              transcript: includeCtx ? stripSpeakerMarkers(selectedSession.transcript).slice(0, 3000) : null,
            })
          : GENERAL_CHAT_INTRO,
        history,
        directive,
      ].filter(Boolean).join('\n\n') + langRule;
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: next, systemPrompt }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      const final = [...next, { role: 'assistant', content: data.content }];
      setChatMessages(final);

      if (selectedSession) {
        try {
          if (!sessionChatId) {
            const chat = await aiChats.create(supabase, selectedSession.title || 'Session chat', final, selectedSession.id);
            setSessionChatId(chat.id);
          } else {
            await aiChats.update(supabase, sessionChatId, final);
          }
        } catch (e) { console.error('[Sessions] save chat:', e?.message); }
      }
    } catch(err) {
      setChatMessages([...next, { role: 'assistant', content: '⚠ ' + err.message }]);
    } finally { setChatLoading(false); }
  }

  // ── copy summary ─────────────────────────────────────────────────────────────
  function copySummary() {
    if (!selectedSession) return;
    const ai = parseAI(selectedSession.ai_analysis);
    // Was `[ai.overview, ai.key_theme, ai.breakthrough, ai.action].join()`: the
    // first is an array (so it copied as a comma run) and the last two are
    // fields the current analysis does not have, so they were always dropped.
    const text = (ai && analysisToText(ai, analysisKind(ai))) || selectedSession.transcript || '';
    navigator.clipboard.writeText(text).catch(() => {});
  }

  // The hint that the summary on screen belongs to the session's other kind:
  // derived at render from the analysis itself, not from a state flag, so it
  // survives navigating away and back rather than resetting on selectSession.
  const selectedAI = selectedSession ? parseAI(selectedSession.ai_analysis) : null;
  const kindMismatched = !!selectedAI && analysisKind(selectedAI) !== kindOf(selectedSession);

  // ─────────────────────────────────────────────────────────────────────────────
  // RENDER
  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <AppLayout>
      <div className={`sessions-layout${detailOpen ? ' show-detail' : ''}`}>

        {/* ── LEFT COLUMN ─────────────────────────────────────────────────────── */}
        <div className="sessions-list" style={{ borderRight: `1px solid ${BORDER}`, background: SURFACE }}>
          {/* Search */}
          <div style={{ padding: '16px 14px 10px' }}>
            <input value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search conversations…"
              style={{ width: '100%', boxSizing: 'border-box', padding: '9px 12px', borderRadius: 9, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 13, outline: 'none', fontFamily: 'inherit' }}
              onFocus={e => e.target.style.borderColor = A}
              onBlur={e  => e.target.style.borderColor = BORDER}
            />
          </div>

          {/* A recording survived a failed transcription or a reload — offer it back
              rather than leaving the user to assume the session is gone. */}
          {!showModal && recovered.map(rec => (
            <div key={rec.id || rec.recordedAt} style={{ margin: '0 14px 12px', background: A + '14', border: `1px solid ${A}55`, borderRadius: 14, padding: '12px 13px' }}>
              {/* Two different situations wear the same banner: audio with no
                  text yet, and audio whose transcript was already paid for and
                  kept. Saying which one it is decides whether the button costs
                  money. One banner per held recording: there can be several. */}
              <p style={{ fontSize: 12.5, fontWeight: 600, color: TEXT, margin: '0 0 4px' }}>
                {rec.transcript ? 'An unsaved session was found'
                  : rec.interrupted ? 'An interrupted recording was found'
                  : rec.noSpeech ? 'A recording with no speech was found'
                  : 'An untranscribed recording was found'}
              </p>
              <p style={{ fontSize: 11.5, color: MUTED, margin: '0 0 10px', lineHeight: 1.5 }}>
                {rec.recordedAt ? `Recorded ${new Date(rec.recordedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ` : ''}
                {fmt(rec.seconds || 0)} · {(rec.blob.size / 1024 / 1024).toFixed(1)} MB —{' '}
                {rec.transcript ? 'the transcript is ready, the session was never saved.'
                  : rec.interrupted ? 'the page closed before Stop; everything recorded until then was kept.'
                  : rec.noSpeech ? 'no speech was detected in it.'
                  : 'transcription never finished.'}
              </p>
              <div style={{ display: 'flex', gap: 7 }}>
                <button onClick={() => resumeRecovered(rec)}
                  style={{ flex: 2, padding: '7px 0', borderRadius: 8, border: 'none', background: A, color: '#fff', fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
                  {rec.transcript ? '↻ Open and save' : '↻ Transcribe'}
                </button>
                <button onClick={() => discardRecovered(rec)}
                  style={{ flex: 1, padding: '7px 0', borderRadius: 8, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 12, cursor: 'pointer' }}>
                  Delete
                </button>
              </div>
            </div>
          ))}

          {limitReason && (
            <div style={{ margin: '0 14px 10px', padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: SURFACE, fontSize: 12, lineHeight: 1.5, color: TEXT }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>
                {limitReason === 'no_plan' ? 'Choose a plan to record'
                  : limitReason === 'trial_used' ? 'Your free minutes are used'
                  : limitReason === 'trial_import' ? 'Uploading is part of the paid plans'
                  : 'You\u2019ve used all sessions this month'}
              </div>
              <div style={{ color: MUTED, marginBottom: 6 }}>{blockedMessage(limitReason)}</div>
              <Link href="/billing" className="sell-link" style={{ color: A, fontWeight: 600, textDecoration: 'none' }}>
                {limitReason === 'limit' ? 'Upgrade plan →' : 'See plans →'}
              </Link>
            </div>
          )}

          {/* Import + Record */}
          <input ref={importInputRef} type="file" accept=".mp3,.m4a,.wav,.mp4,audio/*,video/mp4"
            onChange={handleImportFile} style={{ display: 'none' }} />
          <div style={{ padding: '0 14px 12px', display: 'flex', gap: 8 }}>
            <button onClick={pickImportFile}
              title={onTrial ? 'Uploading files is part of the paid plans' : 'Upload an audio file (mp3, m4a, wav, mp4)'}
              aria-label={onTrial ? 'Upload audio — paid plans only' : 'Upload audio'}
              style={{ flex: 1, padding: '8px 0', borderRadius: 8, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 12, fontWeight: 500, cursor: 'pointer', opacity: onTrial ? 0.6 : 1 }}>
              {onTrial ? '🔒 Upload · paid plans' : '↑ Upload audio'}
            </button>
            {/* Out of minutes: Record looks locked, like Upload, instead of a
                live button that only shows the notice above. */}
            <button onClick={() => openRecordGuarded()} disabled={checkingRec}
              title={limitReason ? 'Your minutes are used — see plans above' : undefined}
              style={{ flex: 1, padding: '8px 0', borderRadius: 999, border: 'none', background: ACCENT_DEEP, color: isDark ? BG : '#fff', fontSize: 12, fontWeight: 600, cursor: checkingRec ? 'wait' : 'pointer', opacity: limitReason ? 0.45 : 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
              {limitReason ? '🔒' : <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="3.5" fill="white" opacity="0.35"/><circle cx="5" cy="5" r="2" fill="white"/></svg>}
              {checkingRec ? 'Opening…' : 'Record'}
            </button>
          </div>

          {/* Paste an existing transcript — no audio involved */}
          <div style={{ padding: '0 14px 12px' }}>
            <button onClick={openPaste}
              title="Paste a transcript you already have. No audio is transcribed; only its analysis uses a little of your minutes."
              style={{ width: '100%', padding: '8px 0', borderRadius: 8, border: `1px solid ${BORDER}`, background: showPaste ? A + '12' : 'transparent', color: showPaste ? A : MUTED, fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
              ✎ Paste transcript
            </button>
          </div>

          {/* Session list */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '0 8px 16px' }}>
            {loading && <p style={{ fontSize: 12, color: MUTED, padding: '8px 6px' }}>Loading…</p>}
            {!loading && filtered.length === 0 && <p style={{ fontSize: 12, color: MUTED, padding: '8px 6px' }}>No sessions yet.</p>}

            {[['TODAY', grouped.TODAY], ['THIS WEEK', grouped.THIS_WEEK], ['EARLIER', grouped.EARLIER]].map(([label, list]) => (
              list.length > 0 && (
                <div key={label}>
                  <p style={{ fontSize: 10, fontWeight: 700, color: MUTED, margin: '18px 6px 8px', textTransform: 'uppercase', letterSpacing: '0.1em' }}>{label}</p>
                  {list.map(s => {
                    const active = selectedSession?.id === s.id;
                    return (
                      <div key={s.id} onClick={() => selectSession(s)}
                        style={{ padding: '12px 14px', borderRadius: 12, marginBottom: 8, cursor: 'pointer', background: active ? A + '12' : BG, border: `1px solid ${active ? A + '55' : BORDER}`, transition: 'border-color 0.12s, background 0.12s' }}
                        onMouseEnter={e => { if (!active) e.currentTarget.style.borderColor = A + '40'; }}
                        onMouseLeave={e => { if (!active) e.currentTarget.style.borderColor = BORDER; }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                          {s.ai_analysis && (
                            <div title="AI analysis available" style={{ width: 6, height: 6, borderRadius: '50%', background: '#8B5CF6', flexShrink: 0 }} />
                          )}
                          <p style={{ fontSize: 14, fontWeight: 600, color: active ? A : TEXT, margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                            {sessionTitle(s)}
                          </p>
                          {mixedKinds && (
                            <span style={{ fontSize: 10, fontWeight: 600, color: MUTED, border: `1px solid ${BORDER}`, borderRadius: 999, padding: '1px 7px', flexShrink: 0 }}>
                              {KIND_LABELS[kindOf(s)]}
                            </span>
                          )}
                        </div>
                        <p style={{ fontSize: 11.5, color: MUTED, margin: '0 0 6px', fontWeight: 500 }}>
                          {fmtTime(s.created_at)}
                          {s.duration ? ` · ${fmtDuration(s.duration)}` : ''}
                        </p>
                        {s.transcript && (
                          <p style={{ fontSize: 12, color: MUTED, margin: 0, lineHeight: 1.5, opacity: 0.85, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                            {s.transcript}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            ))}
          </div>
        </div>

        {/* ── CENTER COLUMN ───────────────────────────────────────────────────── */}
        <div className="sessions-main" style={{ background: BG }}>
          {/* Only rendered by CSS below 800px, where the list is hidden. */}
          {canGoBack && (
            <button className="sessions-back" onClick={backToList}
              style={{ alignItems: 'center', gap: 8, padding: '11px 16px', border: 'none',
                       borderBottom: `1px solid ${BORDER}`, background: SURFACE, color: A,
                       fontSize: 13.5, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit',
                       flexShrink: 0, width: '100%', textAlign: 'left' }}>
              ← All sessions
            </button>
          )}
          {showPaste ? (
            /* ── PASTE TRANSCRIPT (existing text → session, no audio) ─────────────── */
            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', justifyContent: 'center', padding: 28 }}>
              <div style={{ width: '100%', maxWidth: 720, height: 'fit-content', background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 32 }}>
                <p style={{ fontFamily: 'var(--font-serif)', fontSize: 22, fontWeight: 300, color: TEXT, margin: '0 0 6px' }}>Paste transcript</p>
                <p style={{ fontSize: 13, color: MUTED, margin: '0 0 24px', lineHeight: 1.5 }}>
                  Already have the text — from a Zoom recording, another app, or your notes? Paste it in
                  and the session behaves like any other: search, AI analysis, chat.
                </p>

                <p style={{ fontSize: 11, fontWeight: 600, color: MUTED, margin: '0 0 6px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Title</p>
                <input value={pasteTitle} onChange={e => setPasteTitle(e.target.value)}
                  placeholder="Optional — defaults to the date"
                  style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 14, outline: 'none', fontFamily: 'inherit', marginBottom: 18 }} />

                <p style={{ fontSize: 11, fontWeight: 600, color: MUTED, margin: '0 0 6px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Transcript</p>
                <VoiceBox value={pasteText} onChange={setPasteText}>
                  <textarea value={pasteText} onChange={e => setPasteText(e.target.value)}
                    placeholder="Paste your transcript here…"
                    style={{ width: '100%', boxSizing: 'border-box', minHeight: 300, padding: '14px 16px', borderRadius: 12, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 14, resize: 'vertical', outline: 'none', fontFamily: 'inherit', lineHeight: 1.8, paddingRight: 46 }} />
                </VoiceBox>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 8 }}>
                  <span style={{ fontSize: 12, color: MUTED }}>
                    {pasteText.trim() ? `${pasteText.trim().length.toLocaleString('en-US')} characters` : ''}
                  </span>
                </div>

                {pasteError && <p style={{ fontSize: 13, color: '#DC2626', margin: '12px 0 0', lineHeight: 1.5 }}>⚠ {pasteError}</p>}

                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 20 }}>
                  <button onClick={closePaste} disabled={pasteSaving}
                    style={{ padding: '10px 20px', borderRadius: 11, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 14, cursor: 'pointer' }}>
                    Cancel
                  </button>
                  <button onClick={createFromPaste} disabled={!pasteText.trim() || pasteSaving}
                    style={{ padding: '10px 26px', borderRadius: 999, border: 'none', background: pasteText.trim() ? ACCENT_DEEP : BORDER, color: pasteText.trim() && isDark ? BG : '#fff', fontSize: 14, fontWeight: 500, cursor: pasteText.trim() && !pasteSaving ? 'pointer' : 'default' }}>
                    {pasteSaving ? 'Creating…' : 'Create session'}
                  </button>
                </div>
              </div>
            </div>
          ) : showImport ? (
            /* ── IMPORT AUDIO (upload → transcribe → session) ─────────────────────── */
            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', justifyContent: 'center', padding: 28 }}>
              <div style={{ width: '100%', maxWidth: 560, height: 'fit-content', background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 32 }}>
                <p style={{ fontFamily: 'var(--font-serif)', fontSize: 22, fontWeight: 300, color: TEXT, margin: '0 0 6px' }}>Import audio</p>
                <p style={{ fontSize: 13, color: MUTED, margin: '0 0 4px', wordBreak: 'break-all' }}>{importFileName}</p>
                <p style={{ fontSize: 12, color: MUTED, margin: '0 0 24px' }}>mp3, m4a, wav, mp4 — transcribed via AssemblyAI (EU).</p>

                {(importStage === 'uploading' || importStage === 'processing') && (
                  <div style={{ textAlign: 'center', padding: '4px 0' }}>
                    {importStage === 'uploading' ? (
                      <>
                        <p style={{ fontSize: 14, color: TEXT, margin: '0 0 12px' }}>Uploading… {importProgress}%</p>
                        <div style={{ width: '100%', height: 8, borderRadius: 4, background: BORDER, overflow: 'hidden' }}>
                          <div style={{ width: `${importProgress}%`, height: '100%', background: A, transition: 'width 0.2s' }} />
                        </div>
                      </>
                    ) : (
                      <>
                        <div style={{ width: 44, height: 44, border: `3px solid ${BORDER}`, borderTop: `3px solid ${A}`, borderRadius: '50%', margin: '0 auto 16px', animation: 'spin 1s linear infinite' }} />
                        <p style={{ fontSize: 15, color: TEXT, margin: '0 0 6px' }}>Transcribing…</p>
                        <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>This can take a few minutes for a long recording.</p>
                      </>
                    )}
                    <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
                  </div>
                )}

                {importStage === 'done' && (
                  <div style={{ textAlign: 'center', padding: '8px 0' }}>
                    <p style={{ fontSize: 30, margin: '0 0 8px', color: '#15803D' }}>✓</p>
                    <p style={{ fontSize: 15, color: TEXT, margin: '0 0 6px' }}>Done — the session was created.</p>
                    <p style={{ fontSize: 12, color: MUTED, margin: '0 0 20px' }}>The transcript is saved to your sessions.</p>
                    <button onClick={closeImport} style={{ padding: '10px 22px', borderRadius: 11, border: 'none', background: A, color: '#fff', fontSize: 14, fontWeight: 500, cursor: 'pointer' }}>Done</button>
                  </div>
                )}

                {importStage === 'error' && (
                  <div style={{ textAlign: 'center', padding: '8px 0' }}>
                    {/* Size errors carry a copy-pasteable ffmpeg command on a second
                        line — keep the newline and give the command a mono block. */}
                    {(() => {
                      const [head, ...rest] = (importError || 'Could not process the file.').split('\n');
                      const cmd = rest.join('\n').trim();
                      return (
                        <div style={{ margin: '0 0 16px', textAlign: cmd ? 'left' : 'center' }}>
                          <p style={{ fontSize: 14, color: '#DC2626', margin: 0, lineHeight: 1.6 }}>⚠️ {head}</p>
                          {cmd && (
                            <code style={{ display: 'block', marginTop: 10, padding: '10px 12px', borderRadius: 9, background: 'rgba(127,127,127,0.12)', color: MUTED, fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'all' }}>{cmd}</code>
                          )}
                        </div>
                      );
                    })()}
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                      <button onClick={closeImport} style={{ padding: '9px 18px', borderRadius: 11, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 13, cursor: 'pointer' }}>Close</button>
                      <button onClick={() => { closeImport(); pickImportFile(); }} style={{ padding: '9px 18px', borderRadius: 11, border: 'none', background: A, color: '#fff', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>Choose another file</button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : showModal ? (
            /* ── EMBEDDED RECORDING SECTION (replaces the old modal overlay) ─────── */
            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', justifyContent: 'center', padding: 28 }}>
              <div style={{ width: '100%', maxWidth: isReview ? 720 : 560, height: 'fit-content', background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 32 }}>
                {/* Pre-mood */}
                {showPreMood && !isCapturing && (
                  <>
                    <p style={{ fontFamily: 'var(--font-serif)', fontSize: 22, fontWeight: 300, color: TEXT, margin: '0 0 6px' }}>How are you feeling?</p>
                    <p style={{ fontSize: 13, color: MUTED, margin: '0 0 24px' }}>Before starting the session</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'center', marginBottom: 28 }}>
                      {SESSION_MOODS.map((m, i) => (
                        <button key={i} onClick={() => setPreRecordMoodIdx(i)}
                          style={{ width: 48, height: 48, boxSizing: 'border-box', flexShrink: 0, borderRadius: 12, border: `2px solid ${preRecordMoodIdx === i ? A : BORDER}`, background: preRecordMoodIdx === i ? A + '18' : 'transparent', fontSize: 24, cursor: 'pointer' }}>
                          {m.emoji}
                        </button>
                      ))}
                    </div>

                    {/* Session type */}
                    <div role="radiogroup" aria-label="Session type" style={{ display: 'flex', justifyContent: 'center', gap: 6, marginBottom: 20 }}>
                      {SESSION_KINDS.map(k => {
                        const on = recKind === k;
                        return (
                          <button key={k} role="radio" aria-checked={on} onClick={() => setRecKind(rememberKind(k))}
                            style={{ padding: '6px 16px', borderRadius: 999, border: `1px solid ${on ? A : BORDER}`, background: on ? A + '18' : 'transparent', color: on ? A : MUTED, fontSize: 12.5, fontWeight: on ? 600 : 500, cursor: 'pointer', fontFamily: 'inherit' }}>
                            {KIND_LABELS[k]}
                          </button>
                        );
                      })}
                    </div>

                    {/* Audio source: one question anyone can answer. Speakers → the
                        mic hears both voices, whatever app the call is in.
                        Headphones → the call's tab plus the mic, mixed. */}
                    <div style={{ marginBottom: 24 }}>
                      <p style={{ fontSize: 13, color: MUTED, margin: '0 0 8px', textAlign: 'center' }}>How will you hear the session?</p>
                      <div role="radiogroup" aria-label="How you will hear the session" style={{ display: 'flex', gap: 8 }}>
                        {[['mic', '💻', 'Out loud from the laptop'], ['online', '🎧', 'Headphones']].map(([v, icon, label]) => {
                          const on = captureSource === v;
                          return (
                            <button key={v} type="button" role="radio" aria-checked={on} onClick={() => setCaptureSource(v)}
                              style={{ flex: 1, padding: '12px 8px', borderRadius: 12, border: `2px solid ${on ? A : BORDER}`, background: on ? A + '14' : 'transparent', color: on ? TEXT : MUTED, fontSize: 14, fontWeight: on ? 600 : 500, cursor: 'pointer', fontFamily: 'inherit' }}>
                              <span style={{ fontSize: 22, display: 'block', marginBottom: 2 }}>{icon}</span>{label}
                            </button>
                          );
                        })}
                      </div>
                      <p style={{ fontSize: 12, color: MUTED, margin: '8px 0 0', lineHeight: 1.5, textAlign: 'center' }}>
                        {captureSource === 'online'
                          ? 'Open the call in Chrome first (Zoom: \u201cJoin from your browser\u201d). Kevi will show you what to click next.'
                          : 'Sound comes out of the laptop (or speakers), so its microphone hears both of you.'}
                      </p>
                      {micDevices.length > 0 && (
                        <div style={{ textAlign: 'center', marginTop: 6 }}>
                          {!showMicPicker ? (
                            <button type="button" onClick={() => setShowMicPicker(true)}
                              style={{ background: 'none', border: 'none', padding: 0, color: MUTED, fontSize: 11.5, cursor: 'pointer', fontFamily: 'inherit', textDecoration: 'underline' }}>
                              Change microphone
                            </button>
                          ) : (
                            <select value={selectedMicId} onChange={e => setSelectedMicId(e.target.value)}
                              style={{ width: '100%', boxSizing: 'border-box', padding: '9px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 13, fontFamily: 'inherit', outline: 'none' }}>
                              <option value="">{captureSource === 'online' ? 'Automatic (the computer\u2019s own mic)' : 'Default microphone'}</option>
                              {micDevices.map((d, i) => (
                                <option key={d.deviceId || i} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>
                              ))}
                            </select>
                          )}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 10 }}>
                      <button onClick={closeModal} style={{ flex: 1, padding: 11, borderRadius: 12, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
                      <button onClick={() => { setShowPreMood(false); startRecording(); }} style={{ flex: 1, padding: 11, borderRadius: 12, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 14, cursor: 'pointer' }}>Skip</button>
                      <button onClick={startAfterPreMood} style={{ flex: 2, padding: 11, borderRadius: 12, border: 'none', background: A, color: '#fff', fontSize: 14, fontWeight: 500, cursor: 'pointer' }}>Start Recording</button>
                    </div>
                  </>
                )}

                {/* Transcribing */}
                {isTranscribing && (
                  <div style={{ textAlign: 'center', padding: '20px 0' }}>
                    <div style={{ width: 44, height: 44, border: `3px solid ${BORDER}`, borderTop: `3px solid ${A}`, borderRadius: '50%', margin: '0 auto 16px', animation: 'spin 1s linear infinite' }} />
                    {/* A long session spends minutes just getting to the server —
                        show that it is moving instead of an opaque spinner. */}
                    <p style={{ fontSize: 16, color: TEXT, margin: 0 }}>
                      {uploadProgress > 0 && uploadProgress < 100 ? `Uploading the recording… ${uploadProgress}%` : 'Transcribing…'}
                    </p>
                    {uploadProgress > 0 && uploadProgress < 100 && (
                      <div style={{ width: '70%', height: 5, borderRadius: 3, background: BORDER, margin: '12px auto 0', overflow: 'hidden' }}>
                        <div style={{ width: `${uploadProgress}%`, height: '100%', background: A, transition: 'width .2s' }} />
                      </div>
                    )}
                    <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
                  </div>
                )}

                {/* Between "Start Recording" and the first second of audio: the
                    browser's permission prompt is open, or it was refused. Without
                    this the card was empty in both cases. */}
                {!showPreMood && !isCapturing && !isTranscribing && !isReview && (awaitingAccess || speechError) && (
                  <div role="status" style={{ textAlign: 'center', padding: '24px 8px' }}>
                    {awaitingAccess ? (
                      <>
                        <p style={{ fontSize: 15, color: TEXT, margin: '0 0 12px' }}>
                          {captureSource === 'online' ? 'In the window Chrome just opened:' : 'Allow microphone access'}
                        </p>
                        {captureSource === 'online' ? (
                          <ol style={{ textAlign: 'left', fontSize: 13.5, color: TEXT, lineHeight: 1.6, margin: '0 auto', paddingLeft: 22, maxWidth: 320 }}>
                            <li>Click <strong>Chrome Tab</strong> at the top.</li>
                            <li>Click the tab with your call (Zoom, Meet…).</li>
                            <li>Keep <strong>Share tab audio</strong> switched on.</li>
                            <li>Click <strong>Share</strong>, then <strong>Allow</strong> the microphone.</li>
                          </ol>
                        ) : (
                          <p style={{ fontSize: 12.5, color: MUTED, margin: 0, lineHeight: 1.6 }}>
                            Your browser is asking whether Kevi may use the microphone \u2014 choose Allow.
                          </p>
                        )}
                      </>
                    ) : (
                      <>
                        <p style={{ fontSize: 13.5, color: A, margin: '0 0 12px', lineHeight: 1.6 }}>{speechError}</p>
                        <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                          <button onClick={closeModal}
                            style={{ padding: '8px 18px', borderRadius: 9, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 12.5, cursor: 'pointer' }}>
                            Cancel
                          </button>
                          <button onClick={() => startRecording()}
                            style={{ padding: '8px 18px', borderRadius: 9, border: 'none', background: A, color: '#fff', fontSize: 12.5, fontWeight: 500, cursor: 'pointer' }}>
                            Try again
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* Capturing — the ritual screen: a glowing eye, its halo
                    breathing, the level meter as its lashes, and the two
                    controls as quiet pills. */}
                {isCapturing && !isTranscribing && (
                  <>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '18px 0 8px' }}>

                      {/* Eye + halo */}
                      <div style={{ position: 'relative', width: 210, height: 150, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        {/* Centred with margins, not transform: the breathing
                            keyframes animate transform, which would otherwise
                            replace the centring translate and shove the halo
                            off to one side. */}
                        <span className={`eye-glow${isPaused ? '' : ' ritual-halo'}`}
                          style={{ width: 260, height: 260, left: '50%', top: '50%', marginLeft: -130, marginTop: -130 }} />
                        <svg width="150" height="98" viewBox="0 0 150 98" fill="none" style={{ position: 'relative', overflow: 'visible' }} aria-hidden="true">
                          {/* Concentric rings — outermost faintest */}
                          <ellipse cx="75" cy="49" rx="72" ry="45" fill="none" stroke={A} strokeWidth="1"   opacity={isPaused ? 0.16 : 0.30} />
                          <ellipse cx="75" cy="49" rx="57" ry="35" fill="none" stroke={A} strokeWidth="1.1" opacity={isPaused ? 0.22 : 0.45} />
                          <ellipse cx="75" cy="49" rx="42" ry="26" fill="none" stroke={A} strokeWidth="1.4" opacity={isPaused ? 0.30 : 0.72} />
                          <circle  cx="75" cy="49" r="15" fill={ACCENT_DEEP} opacity={isPaused ? 0.45 : 1} />
                          <circle  cx="80" cy="43" r="4.4" fill={SURFACE} opacity="0.85" />
                        </svg>
                      </div>

                      {/* Serif status + elapsed */}
                      <p style={{ fontFamily: 'var(--font-serif)', fontStyle: 'italic', fontSize: 25, color: TEXT, margin: '10px 0 2px', letterSpacing: '0.01em' }}>
                        {isPaused ? 'Paused' : 'Listening…'}
                      </p>
                      <p style={{ fontFamily: 'var(--font-serif)', fontSize: 32, color: A, margin: '0 0 4px', letterSpacing: '0.03em' }}>
                        {fmt(seconds)}
                      </p>

                      {/* Breathing equaliser — the same AudioLevelMeter, restyled */}
                      <div style={{ width: '100%', maxWidth: 340, padding: '10px 0 2px', display: 'flex', justifyContent: 'center' }}>
                        {trialLeftRef.current != null && seconds >= trialLeftRef.current * 60 && (
                  <div role="status" style={{ margin: '0 0 14px', padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: A + '10', fontSize: 12.5, color: TEXT, lineHeight: 1.5, textAlign: 'left' }}>
                    <strong>Your free minutes are used.</strong> Kevi keeps recording the whole session; the transcript will
                    cover the first {Math.round(trialLeftRef.current)} minutes. Choose a plan afterwards to transcribe all of it.
                  </div>
                )}
                <AudioLevelMeter stream={mediaRef.current?.stream} tabTracks={mixRef.current?.tabTracks} source={captureSource} paused={isPaused} A={A} MUTED={MUTED} TEXT={TEXT} />
                      </div>

                      {/* Pill controls */}
                      <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
                        {isPaused
                          ? <button onClick={resumeRecording}
                              style={{ padding: '11px 30px', borderRadius: 999, border: 'none', background: ACCENT_DEEP, color: isDark ? BG : '#fff', fontSize: 14, fontWeight: 500, cursor: 'pointer', letterSpacing: '0.02em' }}>
                              ▶ Resume
                            </button>
                          : <button onClick={pauseRecording}
                              style={{ padding: '11px 30px', borderRadius: 999, border: `1px solid ${A}`, background: 'transparent', color: A, fontSize: 14, fontWeight: 500, cursor: 'pointer', letterSpacing: '0.02em' }}>
                              ⏸ Pause
                            </button>}
                        <button onClick={requestStop}
                          style={{ padding: '11px 32px', borderRadius: 999, border: 'none', background: ACCENT_DEEP, color: isDark ? BG : '#fff', fontSize: 14, fontWeight: 500, cursor: 'pointer', letterSpacing: '0.02em' }}>
                          ⏹ Stop
                        </button>
                      </div>
                      {/* Stop under SHORT_STOP_SECONDS asks first: a stray tap
                          once ended a session at 4 seconds. */}
                      {confirmStop && seconds < SHORT_STOP_SECONDS && (
                        <div role="alertdialog" aria-label="Stop recording?" style={{ marginTop: 14, padding: '12px 14px', borderRadius: 12, border: `1px solid ${BORDER}`, background: SURFACE, textAlign: 'center', maxWidth: 340 }}>
                          <p style={{ fontSize: 13, color: TEXT, margin: '0 0 10px', lineHeight: 1.5 }}>
                            Stop already? Only {seconds} second{seconds === 1 ? '' : 's'} recorded.
                          </p>
                          <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                            <button onClick={() => setConfirmStop(false)} autoFocus
                              style={{ padding: '8px 16px', borderRadius: 999, border: 'none', background: ACCENT_DEEP, color: isDark ? BG : '#fff', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
                              Keep recording
                            </button>
                            <button onClick={requestStop}
                              style={{ padding: '8px 16px', borderRadius: 999, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 13, cursor: 'pointer' }}>
                              Stop anyway
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}

                {/* Review */}
                {isReview && !isCapturing && !isTranscribing && (
                  <>
                    <p style={{ fontSize: 12, fontWeight: 600, color: MUTED, margin: '0 0 14px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Review · {fmt(seconds)}</p>

                    {!postMoodSaved && (
                      <div style={{ background: BG, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '14px 16px', marginBottom: 16 }}>
                        <p style={{ fontSize: 13, fontWeight: 500, color: TEXT, margin: '0 0 10px' }}>How do you feel now?</p>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                          {SESSION_MOODS.map((m, i) => (
                            <button key={i} onClick={() => setPostRecordMoodIdx(i)}
                              style={{ width: 38, height: 38, boxSizing: 'border-box', flexShrink: 0, borderRadius: 9, border: `2px solid ${postRecordMoodIdx === i ? A : BORDER}`, background: postRecordMoodIdx === i ? A + '18' : 'transparent', fontSize: 20, cursor: 'pointer' }}>
                              {m.emoji}
                            </button>
                          ))}
                        </div>
                        <button onClick={savePostMood} disabled={postRecordMoodIdx === null || savingMood}
                          style={{ padding: '7px 16px', borderRadius: 9, border: 'none', background: postRecordMoodIdx !== null ? A : BORDER, color: '#fff', fontSize: 12, fontWeight: 500, cursor: postRecordMoodIdx !== null ? 'pointer' : 'default' }}>
                          {savingMood ? 'Saving…' : 'Save mood'}
                        </button>
                      </div>
                    )}

                    {/* Transcription failed — the audio is still held, so offer the
                        one thing that actually helps: run it again. */}
                    {transcribeFailed && (
                      <div style={{ background: '#DC262610', border: '1px solid #DC262633', borderRadius: 12, padding: '14px 16px', marginBottom: 16 }}>
                        <p style={{ fontSize: 13, fontWeight: 600, color: '#DC2626', margin: '0 0 6px' }}>⚠ Transcription failed</p>
                        <p style={{ fontSize: 12.5, color: MUTED, margin: '0 0 12px', lineHeight: 1.6 }}>
                          The recording is not lost — it is saved on this device
                          {pendingAudioRef.current?.blob ? ` (${(pendingAudioRef.current.blob.size / 1024 / 1024).toFixed(1)} MB)` : ''}.
                          You can try again, or save the session now and type the text in yourself.
                        </p>
                        <button onClick={transcribePending} disabled={isTranscribing}
                          style={{ padding: '8px 18px', borderRadius: 9, border: 'none', background: A, color: '#fff', fontSize: 12.5, fontWeight: 500, cursor: 'pointer' }}>
                          ↻ Retry transcription
                        </button>
                      </div>
                    )}

                    <p style={{ fontSize: 11, fontWeight: 600, color: MUTED, margin: '0 0 6px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Transcript</p>
                    {speechError && <p style={{ fontSize: 12, color: A, margin: '0 0 6px' }}>{speechError}</p>}
                    <VoiceBox value={transcript} onChange={setTranscript}>
                      <textarea value={transcript} onChange={e => setTranscript(e.target.value)}
                        placeholder="No transcript — you can type manually"
                        style={{ width: '100%', boxSizing: 'border-box', minHeight: 240, padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 13, resize: 'vertical', outline: 'none', fontFamily: 'inherit', lineHeight: 1.7, marginBottom: 12, paddingRight: 46 }} />
                    </VoiceBox>

                    <p style={{ fontSize: 11, fontWeight: 600, color: MUTED, margin: '0 0 6px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Notes</p>
                    <VoiceBox value={recNotes} onChange={setRecNotes}>
                      <textarea value={recNotes} onChange={e => setRecNotes(e.target.value)}
                        placeholder="Add notes…"
                        style={{ width: '100%', boxSizing: 'border-box', minHeight: 60, padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 13, resize: 'vertical', outline: 'none', fontFamily: 'inherit', lineHeight: 1.7, marginBottom: 16, paddingRight: 46 }} />
                    </VoiceBox>

                    {saveError && <p style={{ fontSize: 12, color: '#DC2626', margin: '0 0 10px' }}>⚠ {saveError}</p>}
                    {/* "Discard" used to only close: the recording came back on a
                        banner, which read as a bug. Now Later keeps it, Delete
                        deletes it — after asking. */}
                    {confirmDelete && !saved && (
                      <div role="alertdialog" aria-label="Delete recording?" style={{ marginBottom: 10, padding: '10px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, fontSize: 12.5, color: TEXT, lineHeight: 1.5 }}>
                        Delete this recording{transcript ? ' and its transcript' : ''}? It can&apos;t be recovered.
                        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                          <button onClick={() => setConfirmDelete(false)} autoFocus
                            style={{ padding: '6px 14px', borderRadius: 999, border: 'none', background: A, color: '#fff', fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>Keep</button>
                          <button onClick={deleteReviewedRecording}
                            style={{ padding: '6px 14px', borderRadius: 999, border: '1px solid #DC2626', background: 'transparent', color: '#DC2626', fontSize: 12, cursor: 'pointer' }}>Delete</button>
                        </div>
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 10 }}>
                      <button onClick={() => setConfirmDelete(true)} disabled={saving || saved} title="Delete this recording"
                        style={{ flex: 1, padding: 11, borderRadius: 11, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 13, cursor: 'pointer' }}>Delete</button>
                      <button onClick={closeModal} disabled={saving} title="Close and keep the recording to save later"
                        style={{ flex: 1, padding: 11, borderRadius: 11, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 13, cursor: 'pointer' }}>Later</button>
                      <button onClick={saveSession} disabled={saving || saved}
                        style={{ flex: 2, padding: 11, borderRadius: 11, border: 'none', background: saved ? '#15803D' : A, color: '#fff', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
                        {saved ? '✓ Saved!' : saving ? 'Saving…' : 'Save Session'}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : !selectedSession ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 12 }}>
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke={MUTED} strokeWidth="1.2"><rect x="3" y="3" width="18" height="18" rx="3"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>
              <p style={{ fontSize: 15, color: MUTED, margin: 0 }}>Select a session to view details</p>
            </div>
          ) : (
            <>
              {/* Header */}
              <div style={{ padding: '20px 28px 0', borderBottom: `1px solid ${BORDER}`, background: SURFACE }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2 style={{ fontSize: 20, fontWeight: 600, color: TEXT, margin: '0 0 4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {sessionTitle(selectedSession)}
                    </h2>
                    <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>
                      {new Date(selectedSession.created_at).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                      {selectedSession.duration ? ` · ${fmt(selectedSession.duration)}` : ''}
                      {selectedSession.mood_before != null && selectedSession.mood_after != null
                        ? ` · Mood ${selectedSession.mood_before}/10 → ${selectedSession.mood_after}/10` : ''}
                    </p>
                    <div role="radiogroup" aria-label="Session type" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                      {SESSION_KINDS.map(k => {
                        const on = kindOf(selectedSession) === k;
                        return (
                          <button key={k} role="radio" aria-checked={on} onClick={() => changeKind(k)}
                            style={{ padding: '3px 11px', borderRadius: 999, border: `1px solid ${on ? A : BORDER}`, background: on ? A + '18' : 'transparent', color: on ? A : MUTED, fontSize: 11.5, fontWeight: on ? 600 : 500, cursor: on ? 'default' : 'pointer', fontFamily: 'inherit' }}>
                            {KIND_LABELS[k]}
                          </button>
                        );
                      })}
                      {kindMismatched && <span style={{ fontSize: 11.5, color: MUTED }}>Type changed — run Re-analyze to update the summary.</span>}
                      {kindError && <span style={{ fontSize: 11.5, color: '#DC2626' }}>{kindError}</span>}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexShrink: 0, marginLeft: 16 }}>
                    <button onClick={copySummary}
                      style={{ padding: '7px 14px', borderRadius: 8, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 12, cursor: 'pointer' }}>
                      Copy summary
                    </button>
                    <button onClick={() => deleteSession(selectedSession)}
                      style={{ padding: '7px 10px', borderRadius: 8, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 14, cursor: 'pointer' }}>
                      🗑️
                    </button>
                  </div>
                </div>

                {/* Tabs */}
                <div style={{ display: 'flex', gap: 0 }}>
                  {['transcript', 'summary', 'notes'].map(tab => (
                    <button key={tab} onClick={() => setActiveTab(tab)}
                      style={{ padding: '9px 18px', border: 'none', background: 'transparent', fontSize: 13, fontWeight: activeTab === tab ? 600 : 400, color: activeTab === tab ? A : MUTED, cursor: 'pointer', borderBottom: activeTab === tab ? `2px solid ${A}` : '2px solid transparent', marginBottom: -1, textTransform: 'capitalize' }}>
                      {tab}
                    </button>
                  ))}
                </div>
              </div>

              {/* A cut trial session: its audio is kept for a full transcript. */}
              {(selectedSession.full_audio_path || fullTxMsg) && (
                <div style={{ margin: '0 24px', padding: '12px 14px', borderRadius: 12, border: `1px solid ${A}55`, background: A + '10', fontSize: 13, color: TEXT, lineHeight: 1.55 }}>
                  {selectedSession.full_audio_path && (
                    <>
                      <strong>This transcript stops where your free minutes ran out.</strong> The whole recording is kept
                      for 30 days — transcribe all of it with a plan.
                      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                        <button onClick={transcribeWhole} disabled={fullTx === 'running'}
                          style={{ padding: '7px 14px', borderRadius: 8, border: 'none', background: A, color: '#fff', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>
                          {fullTx === 'running' ? 'Transcribing the whole session…' : 'Transcribe the whole session'}
                        </button>
                        <Link href="/billing" className="sell-link" style={{ alignSelf: 'center', color: A, fontSize: 12.5, fontWeight: 600, textDecoration: 'none' }}>See plans →</Link>
                      </div>
                    </>
                  )}
                  {fullTxMsg && <div style={{ marginTop: selectedSession.full_audio_path ? 8 : 0, color: fullTx === 'error' ? '#DC2626' : TEXT }}>{fullTxMsg}</div>}
                </div>
              )}

              {/* Tab content */}
              <div style={{ flex: 1, overflowY: 'auto', padding: 28 }}>

                {/* Summary tab */}
                {activeTab === 'summary' && (() => {
                  const ai = parseAI(selectedSession.ai_analysis);
                  if (!ai) return (
                    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 14 }}>
                      <p style={{ fontSize: 15, color: MUTED, margin: 0, textAlign: 'center' }}>No AI analysis yet</p>
                      {analyseError && <p style={{ fontSize: 12, color: '#DC2626', margin: 0, textAlign: 'center' }}>{analyseError}</p>}
                      <button onClick={analyseSession} disabled={analysing || !selectedSession?.transcript}
                        style={{ padding: '11px 30px', borderRadius: 999, border: 'none', background: selectedSession?.transcript ? ACCENT_DEEP : BORDER, color: selectedSession?.transcript && isDark ? BG : '#fff', fontSize: 14, fontWeight: 500, cursor: selectedSession?.transcript ? 'pointer' : 'default', display: 'flex', alignItems: 'center', gap: 8 }}>
                        {analysing ? '⏳ Analysing…' : '✦ Analyse'}
                      </button>
                      {/* Dead end otherwise: say how to get a transcript, and go there. */}
                      {!selectedSession?.transcript && (
                        <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>
                          Session needs a transcript to analyse —{' '}
                          <button onClick={() => setActiveTab('transcript')}
                            style={{ padding: 0, border: 'none', background: 'none', color: A, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer', textDecoration: 'underline' }}>
                            paste it manually
                          </button>
                        </p>
                      )}
                    </div>
                  );
                  const SECTIONS = [...fieldsForKind(analysisKind(ai)), ...LEGACY_ANALYSIS_FIELDS];
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10 }}>
                        {/* The summary is the model's reading of the session, not a record of it. */}
                        <span style={{ fontSize: 12, color: MUTED, marginRight: 'auto', lineHeight: 1.4 }}>Written by AI — it can get things wrong. Check it against your memory and the transcript.</span>
                        {analyseError && <span style={{ fontSize: 12, color: '#DC2626' }}>{analyseError}</span>}
                        <button onClick={analyseSession} disabled={analysing}
                          style={{ padding: '6px 14px', borderRadius: 9, border: `1px solid ${BORDER}`, background: 'transparent', color: analysing ? MUTED : A, fontSize: 12.5, fontWeight: 500, cursor: analysing ? 'default' : 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                          {analysing ? '⏳ Re-analysing…' : '↻ Re-analyze'}
                        </button>
                      </div>
                      {SECTIONS.filter(({ key }) => hasValue(ai[key])).map(({ key, label, color }) => (
                        <div key={key} style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderLeft: `4px solid ${color}`, borderRadius: 12, padding: '16px 18px' }}>
                          <p className="ritual-label" style={{ margin: '0 0 8px' }}>{label}</p>
                          {Array.isArray(ai[key])
                            ? <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {ai[key].map((item, i) => (
                                  <li key={i} style={{ fontSize: 14, color: TEXT, lineHeight: 1.6 }}>
                                    {typeof item === 'string' ? item : (
                                      // A practice, step, goal or obstacle carries the
                                      // reason it exists; the headline alone turns it
                                      // back into generic advice.
                                      <>
                                        {item?.task ?? item?.goal ?? item?.obstacle}
                                        {item?.status && GOAL_STATUS_LABELS[item.status] && (
                                          <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: MUTED, border: `1px solid ${BORDER}`, borderRadius: 999, padding: '1px 7px' }}>
                                            {GOAL_STATUS_LABELS[item.status]}
                                          </span>
                                        )}
                                        {[item?.due && `Due: ${item.due}`, item?.progress, item?.context].filter(Boolean).length > 0 && (
                                          <span style={{ display: 'block', fontSize: 12.5, color: MUTED, marginTop: 3, lineHeight: 1.5 }}>
                                            {[item?.due && `Due: ${item.due}`, item?.progress, item?.context].filter(Boolean).join(' · ')}
                                          </span>
                                        )}
                                      </>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            : <p style={{ fontSize: 14, color: TEXT, margin: 0, lineHeight: 1.7 }}>{ai[key]}</p>}
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* Transcript tab */}
                {activeTab === 'transcript' && (() => {
                  const hasTranscript = !!selectedSession.transcript;
                  // With no transcript the editor IS the empty state — there is
                  // nothing to look at, so don't make the user hunt for "Edit".
                  const editing = editingTranscript || !hasTranscript;

                  if (editing) {
                    return (
                      <div>
                        {!hasTranscript && (
                          <p style={{ fontSize: 13.5, color: MUTED, margin: '0 0 12px', lineHeight: 1.6 }}>
                            No transcript yet. Paste or type the text — once saved, AI analysis and search become available for this session.
                          </p>
                        )}
                        <VoiceBox value={transcriptDraft} onChange={setTranscriptDraft}>
                          <textarea value={transcriptDraft} onChange={e => setTranscriptDraft(e.target.value)}
                            placeholder="Paste the transcript text…"
                            style={{ width: '100%', boxSizing: 'border-box', minHeight: 340, padding: '14px 16px', borderRadius: 12, border: `1px solid ${BORDER}`, background: SURFACE, color: TEXT, fontSize: 14, resize: 'vertical', outline: 'none', fontFamily: 'inherit', lineHeight: 1.8, paddingRight: 46 }} />
                        </VoiceBox>
                        {transcriptError && <p style={{ fontSize: 12.5, color: '#DC2626', margin: '10px 0 0' }}>⚠ {transcriptError}</p>}
                        <div style={{ marginTop: 12, display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                          {hasTranscript && (
                            <button onClick={cancelEditTranscript} disabled={savingTranscript}
                              style={{ padding: '9px 20px', borderRadius: 10, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 13, cursor: 'pointer' }}>
                              Cancel
                            </button>
                          )}
                          <button onClick={saveTranscript} disabled={savingTranscript || !transcriptDraft.trim()}
                            style={{ padding: '9px 24px', borderRadius: 10, border: 'none', background: transcriptDraft.trim() ? A : BORDER, color: '#fff', fontSize: 13, fontWeight: 500, cursor: transcriptDraft.trim() ? 'pointer' : 'default' }}>
                            {savingTranscript ? 'Saving…' : (hasTranscript ? 'Save' : 'Save transcript')}
                          </button>
                        </div>
                      </div>
                    );
                  }

                  const editBar = (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
                      <button onClick={startEditTranscript}
                        style={{ padding: '7px 16px', borderRadius: 9, border: `1px solid ${BORDER}`, background: 'transparent', color: MUTED, fontSize: 12.5, cursor: 'pointer' }}>
                        ✎ Edit
                      </button>
                    </div>
                  );

                  const parsed = parseSpeakerTurns(selectedSession.transcript);
                  if (!parsed)
                    return (
                      <div>
                        {editBar}
                        <p style={{ fontSize: 14, color: TEXT, lineHeight: 1.9, whiteSpace: 'pre-wrap', margin: 0 }}>{selectedSession.transcript}</p>
                      </div>
                    );
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      {editBar}
                      {parsed.turns.map((turn, i) => {
                        const role = parsed.roleMap[turn.speaker];
                        // Warm on-brand palette: terracotta for the primary speaker,
                        // muted taupe for the second — no off-palette colors. Keyed
                        // on the original role value, not the display label below.
                        const badgeColor = role === 'Client' ? A : MUTED;
                        // roleMap only ever says 'Client' | 'Therapist' — for a
                        // coaching session the non-client speaker is the coach, not
                        // the therapist. transcriptFormat.js itself stays kind-blind;
                        // this is display-only.
                        const displayRole = (role === 'Therapist' && kindOf(selectedSession) === 'coaching') ? 'Coach' : role;
                        const label = parsed.multiSpeaker ? displayRole : `Speaker ${turn.speaker}`;
                        return (
                          <div key={i} style={{ display: 'flex', gap: 12, background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '14px 16px' }}>
                            <div style={{ width: 30, height: 30, flexShrink: 0, borderRadius: '50%', background: badgeColor, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 700 }}>
                              {turn.speaker}
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
                                <span style={{ fontSize: 12.5, fontWeight: 600, color: TEXT }}>{label}</span>
                                {turn.time && <span style={{ fontSize: 11.5, color: MUTED }}>{turn.time}</span>}
                              </div>
                              <p style={{ fontSize: 14, color: TEXT, lineHeight: 1.7, margin: 0, whiteSpace: 'pre-wrap' }}>{turn.text}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}

                {/* Notes tab */}
                {activeTab === 'notes' && (
                  <div>
                    <VoiceBox value={sessionNotes} onChange={setSessionNotes}>
                      <textarea value={sessionNotes} onChange={e => setSessionNotes(e.target.value)}
                        placeholder="Add notes about this session…"
                        style={{ width: '100%', boxSizing: 'border-box', minHeight: 280, padding: '14px 16px', borderRadius: 12, border: `1px solid ${BORDER}`, background: SURFACE, color: TEXT, fontSize: 14, resize: 'vertical', outline: 'none', fontFamily: 'inherit', lineHeight: 1.8, paddingRight: 46 }} />
                    </VoiceBox>
                    <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
                      <button onClick={saveNotes} disabled={savingNotes}
                        style={{ padding: '9px 24px', borderRadius: 10, border: 'none', background: A, color: '#fff', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
                        {savingNotes ? 'Saving…' : 'Save notes'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* ── RIGHT COLUMN ────────────────────────────────────────────────────── */}
        <div className="sessions-chat" style={{ borderLeft: `1px solid ${BORDER}`, background: SURFACE }}>
          {/* Header — New chat */}
          <div style={{ padding: '12px 14px', borderBottom: `1px solid ${BORDER}` }}>
            <button onClick={() => { setChatMessages([]); setSessionChatId(null); setChatDirective(null); }}
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '10px 0', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: A, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
              onMouseEnter={e => e.currentTarget.style.borderColor = A + '55'}
              onMouseLeave={e => e.currentTarget.style.borderColor = BORDER}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={A} strokeWidth="2.4" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              New chat
            </button>
          </div>

          {/* Messages */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '16px 14px' }}>
            {chatMessages.length === 0 && (
              <div style={{ padding: '8px 2px' }}>
                <p style={{ fontSize: 13, color: TEXT, fontWeight: 600, margin: '0 0 4px' }}>
                  {selectedSession
                    ? CHAT_COPY.ask(selectedSession.title || 'this session')
                    : CHAT_COPY.askSessions}
                </p>
                <p style={{ fontSize: 12, color: MUTED, margin: '0 0 16px', lineHeight: 1.6 }}>
                  {CHAT_COPY.tryOne}
                </p>
                <SuggestionList compact onPick={q => sendChat(q)} disabled={chatLoading} suggestions={suggestionsForKind(kindOf(selectedSession))} />

                {/* The CBT prompts are set apart from the questions above:
                    those retrieve something, these start a piece of work. One
                    undifferentiated list would have hidden the difference. */}
                <p style={{ fontSize: 11, color: MUTED, margin: '18px 0 8px', letterSpacing: '0.04em' }}>
                  {CHAT_COPY.cbtLabel}
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {CBT_PRESETS.map(p => (
                    <button key={p.id} onClick={() => sendChat(p.message, p)} disabled={chatLoading}
                      style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '11px 13px', borderRadius: 11, border: `1px solid ${A}44`, background: A + '0F', color: TEXT, fontSize: 12.5, fontWeight: 500, lineHeight: 1.4, cursor: 'pointer', textAlign: 'left' }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = A + '99'; e.currentTarget.style.background = A + '1A'; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = A + '44'; e.currentTarget.style.background = A + '0F'; }}>
                      <span style={{ fontSize: 14, flexShrink: 0 }}>{p.icon}</span>
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {chatMessages.map((m, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start' }}>
                  <div style={{
                    maxWidth: '85%', padding: '9px 13px', fontSize: 13, lineHeight: 1.6,
                    borderRadius: m.role === 'user' ? '14px 14px 3px 14px' : '14px 14px 14px 3px',
                    background: m.role === 'user' ? A : BG,
                    color: m.role === 'user' ? '#fff' : TEXT,
                    border: m.role === 'user' ? 'none' : `1px solid ${BORDER}`,
                  }}>
                    {m.role === 'user' ? <span style={{ whiteSpace: 'pre-wrap' }}>{m.content}</span> : <ChatText text={m.content} />}
                  </div>
                </div>
              ))}
              {chatLoading && (
                <div style={{ display: 'flex' }}>
                  <div style={{ padding: '9px 13px', borderRadius: '14px 14px 14px 3px', background: BG, border: `1px solid ${BORDER}`, color: MUTED, fontSize: 13 }}>…</div>
                </div>
              )}
              <div ref={chatBottomRef} />
            </div>
          </div>

          {/* Input */}
          <div style={{ padding: '10px 14px', borderTop: `1px solid ${BORDER}`, minWidth: 0, boxSizing: 'border-box' }}>
            {/* Once the thread has started the preset buttons above are gone,
                but "Help me reframe" only has something to work with once there
                IS a conversation — so both stay reachable here as chips. */}
            {/* Once the thread has started the empty-state block is gone, but
                everything in it is still worth reaching — the general questions
                as much as the CBT prompts. Behind a toggle rather than a
                permanent row: six buttons stacked over the input would crowd
                out the thing you actually type in. */}
            {chatMessages.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                <button onClick={() => setShowSuggestions(v => !v)}
                  style={{ background: 'none', border: 'none', padding: 0, color: MUTED, fontSize: 11.5, cursor: 'pointer', fontFamily: 'inherit' }}>
                  {showSuggestions ? '✕ Hide suggestions' : '✦ Suggestions'}
                </button>
                {showSuggestions && (
                  <div style={{ marginTop: 7 }}>
                    <SuggestionList compact disabled={chatLoading}
                      onPick={q => { sendChat(q); setShowSuggestions(false); }}
                      suggestions={suggestionsForKind(kindOf(selectedSession))} />
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, marginTop: 7, flexWrap: 'wrap' }}>
                  {CBT_PRESETS.map(p => (
                    <button key={p.id} onClick={() => { sendChat(p.message, p); setShowSuggestions(false); }} disabled={chatLoading}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 10px', borderRadius: 8, border: `1px solid ${A}44`, background: A + '0F', color: A, fontSize: 11.5, fontWeight: 500, cursor: chatLoading ? 'default' : 'pointer', opacity: chatLoading ? 0.5 : 1, fontFamily: 'inherit' }}
                      onMouseEnter={e => { if (!chatLoading) e.currentTarget.style.borderColor = A + '99'; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = A + '44'; }}>
                      <span style={{ flexShrink: 0 }}>{p.icon}</span>
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Add-context chip */}
            <div style={{ marginBottom: 8 }}>
              {selectedSession ? (
                <button onClick={() => setAttachContext(v => !v)}
                  title={attachContext ? 'Session transcript is attached as context — click to detach' : 'Click to attach this session as context'}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '5px 10px', borderRadius: 8, border: `1px solid ${attachContext ? A + '55' : BORDER}`, background: attachContext ? A + '12' : BG, color: attachContext ? A : MUTED, fontSize: 11.5, fontWeight: 500, cursor: 'pointer' }}>
                  <span style={{ flexShrink: 0 }}>{attachContext ? '📎' : '＋'}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {attachContext ? (selectedSession.title || 'This session') : 'Add context'}
                  </span>
                  {attachContext && <span style={{ flexShrink: 0, opacity: 0.7 }}>✕</span>}
                </button>
              ) : (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 8, border: `1px dashed ${BORDER}`, color: MUTED, fontSize: 11.5 }}>
                  ＋ Add context — select a session
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input value={chatInput} onChange={e => setChatInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !e.shiftKey && sendChat()}
                placeholder="Ask anything about your conversations…"
                style={{ flex: 1, minWidth: 0, padding: '9px 12px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 12, outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box' }}
                onFocus={e => e.target.style.borderColor = A}
                onBlur={e  => e.target.style.borderColor = BORDER}
              />
              <MicButton value={chatInput} onChange={setChatInput} size={30} style={{ alignSelf: 'center' }} />
              <button onClick={() => sendChat()} disabled={!chatInput.trim() || chatLoading}
                style={{ padding: '9px 14px', borderRadius: 10, border: 'none', background: chatInput.trim() ? A : BORDER, color: '#fff', fontSize: 12, fontWeight: 500, cursor: chatInput.trim() ? 'pointer' : 'default', flexShrink: 0 }}>
                ↑
              </button>
            </div>

            {/* Always visible, never dismissible: the CBT prompts above are the
                closest this app comes to clinical language, and the line that
                says it is not clinical has to sit in the same frame. */}
            {/* The panel is overflow:hidden, so anything wider than it is
                silently cut rather than wrapped. Long words get a break point
                and the box is told it may shrink. */}
            {/* Its own box, not whatever the row above happens to leave: full
                width of the padded container, never wider, wrapping rather than
                running past the edge that overflow:hidden would cut. */}
            <p style={{
              fontSize: 10.5, color: MUTED, margin: '9px 0 0', lineHeight: 1.5,
              textAlign: 'center', width: '100%', maxWidth: '100%', minWidth: 0,
              boxSizing: 'border-box', padding: '0 2px',
              whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word',
            }}>
              {CHAT_COPY.disclaimer}
            </p>
          </div>
        </div>

      </div>
    </AppLayout>
  );
}

export default function SessionsPage() {
  return (
    <Suspense>
      <SessionsPageInner />
    </Suspense>
  );
}
