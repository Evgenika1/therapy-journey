'use client';
import { useState, useEffect, useRef } from 'react';
import { passwordProblem } from '@/lib/passwordPolicy';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/supabase';
import { useTheme } from '@/lib/ThemeContext';
import { canCreateAccount, consentMetadata } from '@/lib/signupConsent';
import { sourceFromParams, sourceMetadata } from '@/lib/attribution';
import { countStep } from '@/lib/funnelSteps';
import { FREE_TRIAL_MINUTES, PLANS } from '@/lib/plans';

export default function AuthPage() {
  const router     = useRouter();
  const [supabase] = useState(() => createClient());
  const { BG, WHITE, CORAL, H1, BODY, SEC, BORDER, ERR, isDark } = useTheme();

  const [mode,        setMode]        = useState('signin');
  const [email,       setEmail]       = useState('');
  const [password,    setPassword]    = useState('');
  const [confirm,     setConfirm]     = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newConfirm,  setNewConfirm]  = useState('');
  const [loading,     setLoading]     = useState(false);
  const [error,       setError]       = useState('');
  const [info,        setInfo]        = useState('');
  const [consent,     setConsent]     = useState(false);
  // "Send again" on the check-your-email screen: idle | sending | sent | error.
  // A mail provider can refuse or delay the first one (iCloud rejects some
  // mail from young domains outright), so the person needs a way to retry
  // other than registering again.
  const [resend,      setResend]      = useState('idle');

  const inputStyle = {
    width: '100%', boxSizing: 'border-box',
    padding: '13px 16px',
    background: isDark ? '#1e1e1e' : BG,
    border: `1px solid ${BORDER}`,
    borderRadius: 12, fontSize: 14, color: H1, outline: 'none',
  };

  const btnStyle = (disabled) => ({
    width: '100%', padding: '13px', marginTop: 16, borderRadius: 12,
    border: 'none', background: disabled ? CORAL + '60' : CORAL,
    color: '#fff', fontSize: 14, fontWeight: 500,
    cursor: disabled ? 'default' : 'pointer',
  });

  // "Send a new reset link" on /auth/confirm opens straight onto the form.
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('mode');
    if (wanted === 'forgot') setMode('forgot');
    // "Start free" on the welcome page opens straight on Create Account.
    if (wanted === 'signup') setMode('signup');
  }, []);

  useEffect(() => {
    if (!supabase) return;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') {
        setMode('reset-password');
        setError(''); setInfo('');
      }
    });
    return () => subscription.unsubscribe();
  }, [supabase]);

  // Anonymous step counts for the sign-up form (src/lib/funnelSteps.js).
  const step = (name) => countStep(supabase, name, window.location.search);
  const viewCounted = useRef(false);
  useEffect(() => {
    if (mode !== 'signup' || viewCounted.current || !supabase) return;
    viewCounted.current = true;
    countStep(supabase, 'signup_view', window.location.search);
  }, [mode, supabase]);

  function switchMode(m) {
    setMode(m); setError(''); setInfo(''); setPassword(''); setConfirm(''); setConsent(false);
  }

  async function handleSignIn(e) {
    e.preventDefault();
    setError(''); setInfo('');
    if (!supabase) { setError('Supabase is not configured.'); return; }
    if (!email.trim())  { setError('Please enter your email.'); return; }
    if (!password)      { setError('Please enter your password.'); return; }
    setLoading(true);
    try {
      const { error: err } = await supabase.auth.signInWithPassword({
        email: email.trim().toLowerCase(), password,
      });
      if (err) {
        if (err.message.toLowerCase().includes('email not confirmed')) {
          throw new Error('Email not confirmed yet — check your inbox for a confirmation link.');
        }
        throw err;
      }
      router.push('/');
    } catch (err) {
      setError(err.message);
      setLoading(false);
    }
  }

  async function handleSignUp(e) {
    e.preventDefault();
    setError(''); setInfo('');
    if (!supabase)            { setError('Supabase is not configured.'); return; }
    step('signup_submit');
    if (!email.trim())        { step('bad_email'); setError('Please enter your email.'); return; }
    if (!password)            { step('bad_password'); setError('Please enter a password.'); return; }
    if (passwordProblem(password)) { step('bad_password'); setError(passwordProblem(password)); return; }
    if (password !== confirm) { step('password_mismatch'); setError('Passwords do not match.'); return; }
    // The disabled button is the main guard; this catches a submit by Enter.
    if (!canCreateAccount({ consent })) { step('no_consent'); setError('Please confirm the checkbox to create an account.'); return; }
    setLoading(true);
    let counted = false;
    try {
      const { data, error: err } = await supabase.auth.signUp({
        email: email.trim().toLowerCase(), password,
        // Links from our emails land on /auth/confirm (see src/lib/authLink.js).
        options: {
          // Which ad or post brought them, if any (src/lib/attribution.js).
          data: { ...consentMetadata(), ...sourceMetadata(sourceFromParams(new URLSearchParams(window.location.search))) },
          emailRedirectTo: `${window.location.origin}/auth/confirm` },
      });
      if (err) {
        if (err.message?.toLowerCase().includes('sending confirmation email') ||
            err.message?.toLowerCase().includes('unexpected_failure')) {
          step('email_send_error');
          counted = true;
          throw new Error('We couldn’t send your confirmation email. Please try again in a few minutes, or write to hi@kevi.online.');
        }
        throw err;
      }
      if (data.session) {
        step('signed_in');
        router.push('/');
      } else {
        step('confirm_sent');
        setResend('idle'); setInfo('confirm-sent');
        setLoading(false);
      }
    } catch (err) {
      if (!counted) step('signup_error');
      setError(err.message);
      setLoading(false);
    }
  }

  async function resendConfirmation() {
    if (!supabase || resend === 'sending') return;
    setResend('sending');
    const { error: err } = await supabase.auth.resend({
      type: 'signup',
      email: email.trim().toLowerCase(),
      options: { emailRedirectTo: `${window.location.origin}/auth/confirm` },
    });
    if (err) console.error('[auth] resend confirmation:', err.message);
    setResend(err ? 'error' : 'sent');
  }

  async function handleForgot(e) {
    e.preventDefault();
    setError(''); setInfo('');
    if (!email.trim()) { setError('Please enter your email address.'); return; }
    setLoading(true);
    try {
      const { error: err } = await supabase.auth.resetPasswordForEmail(
        email.trim().toLowerCase(),
        { redirectTo: `${window.location.origin}/auth/confirm` }
      );
      if (err) throw err;
      setInfo('reset-sent');
      setLoading(false);
    } catch (err) {
      setError(err.message);
      setLoading(false);
    }
  }

  async function handleResetPassword(e) {
    e.preventDefault();
    setError('');
    if (!newPassword)               { setError('Please enter a new password.'); return; }
    if (passwordProblem(newPassword)) { setError(passwordProblem(newPassword)); return; }
    if (newPassword !== newConfirm) { setError('Passwords do not match.'); return; }
    setLoading(true);
    try {
      const { error: err } = await supabase.auth.updateUser({ password: newPassword });
      if (err) throw err;
      setInfo('password-updated');
      setLoading(false);
      setTimeout(() => router.push('/'), 2000);
    } catch (err) {
      setError(err.message);
      setLoading(false);
    }
  }

  const shell = (content) => (
    <div className="auth-shell" style={{ minHeight: '100vh', background: BG, fontFamily: 'var(--font-sans)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div className="auth-card" style={{ width: '100%', maxWidth: 420, background: WHITE, borderRadius: 24, padding: '40px 36px', border: `1px solid ${BORDER}` }}>
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <Link href="/" style={{ textDecoration: 'none' }}>
            <h1 style={{ fontSize: 32, fontWeight: 600, fontStyle: 'normal', letterSpacing: '-0.02em', lineHeight: 1.1, color: H1, margin: '0 0 6px', fontFamily: "'Plus Jakarta Sans', sans-serif" }}>kevi</h1>
          </Link>
          <p className="auth-small" style={{ fontSize: 12, color: SEC, margin: 0 }}>Your private companion for therapy and coaching</p>
        </div>
        {content}
      </div>
    </div>
  );

  if (info === 'confirm-sent') return shell(
    <div style={{ textAlign: 'center' }}>
      <div style={{ fontSize: 36, marginBottom: 10 }}>📬</div>
      <h2 style={{ fontSize: 20, fontWeight: 600, color: H1, margin: '0 0 10px' }}>Check your email</h2>
      <p style={{ fontSize: 14, color: BODY, lineHeight: 1.6, margin: '0 0 16px' }}>
        We sent a confirmation link to <strong style={{ display: 'block', margin: '4px 0', color: H1, fontWeight: 700, textDecoration: 'none', overflowWrap: 'anywhere' }}>
          {/* a long address wraps after the @, not mid-word */}
          {email.includes('@') ? <>{email.slice(0, email.indexOf('@'))}<wbr />{email.slice(email.indexOf('@'))}</> : email}
        </strong>
        Click the link to activate your account.
      </p>
      {/* The main line for someone on a phone: recording happens on a computer. */}
      <div className="phone-only" style={{ textAlign: 'left', background: `color-mix(in srgb, ${CORAL} 12%, ${WHITE})`,
        borderLeft: `4px solid ${CORAL}`, borderRadius: 12, padding: '14px 16px', margin: '0 0 18px' }}>
        <p style={{ fontSize: 14, color: H1, lineHeight: 1.55, margin: 0 }}>
          <strong>Kevi records your session on your computer.</strong> After you confirm, open <strong>kevi.online</strong> on
          your laptop and sign in with the same email.
        </p>
      </div>
      <p className="auth-small" style={{ fontSize: 13, color: SEC, lineHeight: 1.6, margin: '0 0 20px' }}>
        Nothing after a few minutes? Check spam, then{' '}
        {/* nowrap keeps the full stop with the link instead of alone on the next line */}
        <span style={{ whiteSpace: 'nowrap' }}>
          {resend === 'sent' ? 'we sent it again'
            : resend === 'sending' ? 'sending…'
            : <button type="button" onClick={resendConfirmation}
                style={{ background: 'none', border: 'none', padding: 0, color: H1, font: 'inherit', fontWeight: 700,
                  textDecoration: 'underline', textUnderlineOffset: 3, cursor: 'pointer' }}>
                send it again
              </button>}.
        </span>
        {resend === 'error' && <> That didn’t work — please try again in a minute.</>}
        <br />Still nothing? Write to <a href="mailto:hi@kevi.online" style={{ color: H1, fontWeight: 600 }}>hi@kevi.online</a>.
      </p>
      {/* Secondary: the next step is the inbox, not this button. */}
      <button onClick={() => { setInfo(''); switchMode('signin'); }}
        style={{ ...btnStyle(false), marginTop: 0, background: 'transparent', color: H1, border: `1.5px solid ${BORDER}`, fontWeight: 600 }}>
        Back to Sign In
      </button>
    </div>
  );

  if (info === 'reset-sent') return shell(
    <div style={{ textAlign: 'center' }}>
      <div style={{ fontSize: 36, marginBottom: 16 }}>📩</div>
      <h2 style={{ fontSize: 18, fontWeight: 500, color: H1, margin: '0 0 12px' }}>Password reset sent</h2>
      <p style={{ fontSize: 14, color: BODY, lineHeight: 1.7, margin: '0 0 24px' }}>
        We sent a link to <strong style={{ color: H1 }}>{email}</strong>. Check your inbox.
      </p>
      <button onClick={() => { setInfo(''); setMode('signin'); }} style={{ ...btnStyle(false), marginTop: 0 }}>
        Back to Sign In
      </button>
    </div>
  );

  if (mode === 'reset-password') return shell(
    info === 'password-updated' ? (
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 36, marginBottom: 12 }}>✅</div>
        <h2 style={{ fontSize: 18, fontWeight: 500, color: H1, margin: '0 0 8px' }}>Password updated</h2>
        <p style={{ fontSize: 13, color: SEC }}>Redirecting you to the app…</p>
      </div>
    ) : (
      <>
        <h2 style={{ fontSize: 17, fontWeight: 500, color: H1, margin: '0 0 20px', textAlign: 'center' }}>Set new password</h2>
        <form onSubmit={handleResetPassword}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)}
              placeholder="New password (min 10 characters)" autoFocus autoComplete="new-password" style={inputStyle} />
            <input type="password" value={newConfirm} onChange={e => setNewConfirm(e.target.value)}
              placeholder="Confirm new password" autoComplete="new-password" style={inputStyle} />
          </div>
          {error && <p style={{ fontSize: 12, color: ERR, margin: '10px 0 0' }}>{error}</p>}
          <button type="submit" disabled={loading} style={btnStyle(loading)}>
            {loading ? 'Updating…' : 'Update Password'}
          </button>
        </form>
      </>
    )
  );

  if (mode === 'forgot') return shell(
    <>
      <h2 style={{ fontSize: 17, fontWeight: 500, color: H1, margin: '0 0 8px', textAlign: 'center' }}>Reset your password</h2>
      <p style={{ fontSize: 13, color: SEC, margin: '0 0 20px', textAlign: 'center', lineHeight: 1.6 }}>
        Enter your email and we'll send you a reset link.
      </p>
      <form onSubmit={handleForgot}>
        <input type="email" value={email} onChange={e => setEmail(e.target.value)}
          placeholder="you@example.com" autoFocus autoComplete="email" style={inputStyle} />
        {error && <p style={{ fontSize: 12, color: ERR, margin: '10px 0 0' }}>{error}</p>}
        <button type="submit" disabled={loading} style={btnStyle(loading)}>
          {loading ? 'Sending…' : 'Send Reset Link'}
        </button>
      </form>
      <button onClick={() => switchMode('signin')}
        style={{ width: '100%', marginTop: 12, padding: '10px', background: 'none', border: 'none', color: SEC, fontSize: 13, cursor: 'pointer' }}>
        ← Back to Sign In
      </button>
    </>
  );

  // Creating an account needs the consent box; signing in never does.
  const submitBlocked = loading || (mode === 'signup' && !canCreateAccount({ consent }));

  return shell(
    <>
      <div style={{ display: 'flex', background: BG, borderRadius: 12, padding: 4, marginBottom: 28, border: `0.5px solid ${BORDER}` }}>
        {[['signin', 'Sign In'], ['signup', 'Create Account']].map(([m, label]) => (
          <button key={m} onClick={() => switchMode(m)} style={{
            flex: 1, padding: '9px 0', borderRadius: 8, border: 'none',
            background: mode === m ? WHITE : 'transparent',
            color: mode === m ? H1 : SEC,
            fontSize: 13, fontWeight: mode === m ? 500 : 400, cursor: 'pointer',
            transition: 'all 0.15s',
          }}>{label}</button>
        ))}
      </div>
      {mode === 'signup' && (
        <p style={{ fontSize: 13, color: BODY, textAlign: 'center', margin: '-12px 0 20px', lineHeight: 1.5 }}>
          Start with <strong>{FREE_TRIAL_MINUTES} free minutes</strong> of recording — no card needed.
          <br /><span style={{ color: SEC, fontSize: 12 }}>Plans from €{PLANS.starter.priceEur}/month after that.</span>
        </p>
      )}

      <form onSubmit={mode === 'signin' ? handleSignIn : handleSignUp}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input type="email" value={email} onChange={e => setEmail(e.target.value)}
            placeholder="you@example.com" autoFocus autoComplete="email" style={inputStyle} />
          <input type="password" value={password} onChange={e => setPassword(e.target.value)}
            placeholder={mode === 'signup' ? 'Password (min 10 characters)' : 'Password'}
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} style={inputStyle} />
          {mode === 'signup' && (
            <input type="password" value={confirm} onChange={e => setConfirm(e.target.value)}
              placeholder="Confirm password" autoComplete="new-password" style={inputStyle} />
          )}
        </div>
        {mode === 'signup' && (
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginTop: 14, fontSize: 12, lineHeight: 1.55, color: SEC, cursor: 'pointer', textAlign: 'left' }}>
            <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}
              required style={{ marginTop: 3, width: 15, height: 15, flexShrink: 0, accentColor: CORAL, cursor: 'pointer' }} />
            <span>
              I&apos;m 18 or older and I agree to the{' '}
              <a href="/terms" target="_blank" rel="noopener noreferrer" style={{ color: CORAL, textDecoration: 'underline', textUnderlineOffset: 2 }}>Terms</a>
              {' '}and{' '}
              <a href="/privacy" target="_blank" rel="noopener noreferrer" style={{ color: CORAL, textDecoration: 'underline', textUnderlineOffset: 2 }}>Privacy Policy</a>.
              {' '}I understand Kevi will process my content, which can include health-related information.
            </span>
          </label>
        )}
        {error && <p style={{ fontSize: 12, color: ERR, margin: '10px 0 0' }}>{error}</p>}
        <button type="submit" disabled={submitBlocked} style={btnStyle(submitBlocked)}>
          {loading
            ? (mode === 'signin' ? 'Signing in…' : 'Creating account…')
            : (mode === 'signin' ? 'Sign In' : 'Create Account')}
        </button>
      </form>

      {/* Sign-up asks for consent with the box above; this line is for signing in. */}
      {mode === 'signin' && <p className="auth-small" style={{ fontSize: 11, color: SEC, margin: '12px 0 0', textAlign: 'center', lineHeight: 1.6 }}>
        By continuing you agree to our{' '}
        <Link href="/terms" style={{ color: SEC, textDecoration: 'underline', textUnderlineOffset: 2 }}>Terms</Link>
        {' '}and{' '}
        <Link href="/privacy" style={{ color: SEC, textDecoration: 'underline', textUnderlineOffset: 2 }}>Privacy Policy</Link>
      </p>}

      {mode === 'signin' && (
        <button onClick={() => switchMode('forgot')}
          style={{ width: '100%', marginTop: 10, padding: '8px', background: 'none', border: 'none', color: SEC, fontSize: 12, cursor: 'pointer' }}>
          Forgot password?
        </button>
      )}

      <p className="auth-small" style={{ fontSize: 11, color: SEC, marginTop: 20, textAlign: 'center', lineHeight: 1.6 }}>
        🔒 Your data is stored securely.
      </p>
    </>
  );
}
