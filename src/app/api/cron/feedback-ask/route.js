import { NextResponse } from 'next/server';
import { serviceSupabase } from '@/lib/stripeServer';
import { sendEmail, feedbackEmail } from '@/lib/email';
import { pickFeedbackRecipients, LATEST_DAYS } from '@/lib/feedbackAsk';

// Daily (vercel.json). One question by email, once, the day after a person's
// second recorded session. Only accounts made since the email existed; the
// mark lives in app metadata (service role only), so it is sent at most once.
// Vercel signs cron calls with CRON_SECRET; nothing else may run this.
export const maxDuration = 60;
const FEEDBACK_SINCE = '2026-12-14T00:00:00Z';

export async function GET(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 });
  }
  const admin = serviceSupabase();
  // Accounts are only asked if made since FEEDBACK_SINCE, so their sessions
  // all fall after it: reading from there sees every one of their sessions.
  const { data: sessions, error } = await admin.from('sessions')
    .select('user_id, created_at, deleted_at')
    .gte('created_at', FEEDBACK_SINCE)
    .limit(5000);
  if (error) {
    console.error('[cron feedback-ask] read:', error.message);
    return NextResponse.json({ error: 'Could not read sessions.' }, { status: 500 });
  }

  let sent = 0;
  for (const id of pickFeedbackRecipients(sessions)) {
    const { data, error: uErr } = await admin.auth.admin.getUserById(id);
    const user = data?.user;
    if (uErr || !user?.email || !user.email_confirmed_at) continue;
    if (new Date(user.created_at) < new Date(FEEDBACK_SINCE)) continue;
    if (user.app_metadata?.feedback_ask_sent) continue;
    // Mark first: a second run must not send a second email.
    const { error: mErr } = await admin.auth.admin.updateUserById(id, {
      app_metadata: { ...(user.app_metadata || {}), feedback_ask_sent: new Date().toISOString() },
    });
    if (mErr) { console.error('[cron feedback-ask] mark:', mErr.message); continue; }
    if (await sendEmail({ to: user.email, ...feedbackEmail(), idempotencyKey: `feedback-ask-${id}` })) sent++;
  }
  console.log('[cron feedback-ask] sent:', sent, `(window ${LATEST_DAYS} days)`);
  return NextResponse.json({ sent });
}
