'use client';
import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase';

// Shown instead of the app pages on a phone. Kevi records a session on a
// computer, so a phone gets one clear step: open kevi.online on the laptop.
// Signing up, signing in, the landing page, the legal pages and the links
// from our emails all work on a phone (globals.css lets them through).
//
// Visibility is switched by CSS (see `.mobile-gate` in globals.css), not by
// reading the window: a JS check would paint the app first and swap it out
// after hydration, so a phone would flash the desktop layout on every load.
// Only the button below needs JS.
//
// There is no phone app yet, so no store badges (removed 2026-12-14).

export default function MobileGate() {
  const [email, setEmail] = useState(null);
  const [state, setState] = useState('idle'); // idle | sending | sent | wait | error

  useEffect(() => {
    let alive = true;
    const supabase = createClient();
    supabase?.auth.getSession().then(({ data }) => { if (alive) setEmail(data?.session?.user?.email ?? null); });
    const { data: { subscription } } = supabase?.auth.onAuthStateChange((_e, session) => {
      if (alive) setEmail(session?.user?.email ?? null);
    }) ?? { data: { subscription: null } };
    return () => { alive = false; subscription?.unsubscribe(); };
  }, []);

  async function emailLink() {
    if (state === 'sending') return;
    setState('sending');
    try {
      const res = await fetch('/api/laptop-link', { method: 'POST' });
      setState(res.ok ? 'sent' : res.status === 429 ? 'wait' : 'error');
    } catch { setState('error'); }
  }

  return (
    <main className="mobile-gate">
      <div className="mobile-gate-inner">
        <span className="mobile-gate-logo">kevi</span>

        {/* Only with a session: someone signed out is on their way to /auth. */}
        {email && <h1 className="mobile-gate-title">You’re in <span className="mobile-gate-check" aria-hidden="true">✓</span></h1>}

        <p className="mobile-gate-text">Kevi records your session on your computer.</p>
        <p className="mobile-gate-text">
          Open <strong>kevi.online</strong> on your laptop before your next session and sign in there
          with the same email{email ? <> (<strong>{email}</strong>)</> : null}.
        </p>

        {email && (
          <>
            <button type="button" className="mobile-gate-btn" onClick={emailLink}
              disabled={state === 'sending' || state === 'sent'}>
              {state === 'sending' ? 'Sending…' : state === 'sent' ? 'Sent — check your email' : 'Email me the link'}
            </button>
            <p className="mobile-gate-note" role="status">
              {state === 'wait' && 'We just sent one — please check your inbox, or try again in a few minutes.'}
              {state === 'error' && 'That didn’t work. Please try again in a minute.'}
            </p>
          </>
        )}
      </div>
    </main>
  );
}
