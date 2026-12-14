import { NextResponse } from 'next/server';
import { getServerUser } from '@/lib/supabaseServer';
import { serviceSupabase } from '@/lib/stripeServer';
import { sendEmail, laptopLinkEmail } from '@/lib/email';
import { laptopLinkWait } from '@/lib/laptopLink';

// POST — email the signed-in person the link to open Kevi on their computer
// (the phone screen's "Email me the link"). Only to their own confirmed
// address, at most once per ten minutes; the time lives in app metadata,
// which only the service role can write.
export async function POST() {
  const { user } = await getServerUser();
  if (!user) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 });
  if (!user.email || !user.email_confirmed_at) return NextResponse.json({ sent: false, reason: 'not_confirmed' }, { status: 400 });

  const wait = laptopLinkWait(user.app_metadata?.laptop_link_sent);
  if (wait > 0) return NextResponse.json({ sent: false, reason: 'wait', wait }, { status: 429 });

  const { error } = await serviceSupabase().auth.admin.updateUserById(user.id, {
    app_metadata: { ...(user.app_metadata || {}), laptop_link_sent: new Date().toISOString() },
  });
  if (error) { console.error('[laptop-link] could not mark:', error.message); return NextResponse.json({ sent: false }, { status: 500 }); }

  const sent = await sendEmail({ to: user.email, ...laptopLinkEmail() });
  return NextResponse.json({ sent }, { status: sent ? 200 : 502 });
}
