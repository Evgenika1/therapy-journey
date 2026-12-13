// One question by email, once, the day after someone's second recorded
// session: by then they have used Kevi twice and can say what helped.
// The email says nothing about what was in the sessions.

const HOUR = 3600 * 1000;
export const WAIT_HOURS = 20;      // let the second session settle first
export const LATEST_DAYS = 14;     // after that the question is stale

// sessions: rows { user_id, created_at, deleted_at? }. Returns the user ids
// whose second (non-deleted) session was between 20 hours and 14 days ago.
export function pickFeedbackRecipients(sessions, now = new Date()) {
  const byUser = new Map();
  for (const s of sessions ?? []) {
    if (!s?.user_id || !s.created_at || s.deleted_at) continue;
    const t = Date.parse(s.created_at);
    if (Number.isNaN(t)) continue;
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
    byUser.get(s.user_id).push(t);
  }
  const nowMs = now.getTime();
  const out = [];
  for (const [user, times] of byUser) {
    if (times.length < 2) continue;
    times.sort((a, b) => a - b);
    const age = nowMs - times[1];
    if (age >= WAIT_HOURS * HOUR && age <= LATEST_DAYS * 24 * HOUR) out.push(user);
  }
  return out;
}
