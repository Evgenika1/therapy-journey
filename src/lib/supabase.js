import { createBrowserClient } from '@supabase/ssr';

// supabase-js runs every auth step (token refresh, getUser, the token lookup in
// front of each query) through one in-process queue, and its fetch has no
// timeout. After a laptop sleep or a long-hidden tab, a refresh request can sit
// on a dead connection forever, and every query queued behind it hangs with it:
// Homework stuck on "Loading…" and "Adding…" (2026-12-23). A deadline on auth
// and database calls turns that into an error the page can show, and frees the
// queue. Storage is left alone: audio uploads legitimately take minutes.
const TIMEOUT_MS = { '/auth/v1/': 15000, '/rest/v1/': 30000 };

function fetchWithTimeout(input, init = {}) {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  const entry = Object.entries(TIMEOUT_MS).find(([path]) => url.includes(path));
  if (!entry || typeof AbortSignal?.timeout !== 'function') return fetch(input, init);
  const deadline = AbortSignal.timeout(entry[1]);
  const signal = init.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([init.signal, deadline])
    : init.signal ?? deadline;
  return fetch(input, { ...init, signal });
}

export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    { global: { fetch: fetchWithTimeout } },
  );
}
