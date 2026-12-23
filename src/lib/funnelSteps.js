// Steps of the sign-up form, counted anonymously per day and source
// (count_funnel_step, migration 030). Fills the gap between a landing visit
// and an account: did they open the form, press the button, hit a validation
// message, get an error, get the confirmation email?
//
// Same privacy as attribution.js: no cookies, nothing about the visitor, just
// a tally. Counting never blocks or breaks the form.

import { sourceFromParams } from './attribution.js';

// Keep in step with the list in migration 030.
export const FUNNEL_STEPS = [
  'signup_view', 'signup_submit', 'bad_email', 'bad_password', 'password_mismatch',
  'no_consent', 'signup_error', 'email_send_error', 'confirm_sent', 'signed_in',
];

export function countStep(supabase, step, search) {
  if (!supabase || !FUNNEL_STEPS.includes(step)) return;
  const { source, campaign } = sourceFromParams(new URLSearchParams(search ?? ''));
  try {
    supabase.rpc('count_funnel_step', { p_step: step, p_source: source, p_campaign: campaign })
      .then(({ error }) => { if (error) console.warn('[funnel]', step, error.message); },
            e => console.warn('[funnel]', step, e?.message));
  } catch (e) {
    console.warn('[funnel]', step, e?.message);
  }
}
