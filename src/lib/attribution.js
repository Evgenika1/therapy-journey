// Where a visitor came from: which ad or post brought them to the landing page,
// and whether they went on to sign up and record a session.
//
// Deliberately small and private. No cookies, no localStorage, no analytics
// vendor, no IP or device id: the landing page counts a visit per source in our
// own database (count_landing_visit, migration 029), and passes the source on
// in the "Start free" link itself. The sign-up form puts it into the new
// account's metadata, so the funnel can say "12 visits from reddit, 3 sign-ups,
// 1 recorded a session". Nothing else about the visitor is kept.
//
// This file has no React and no Supabase, so it can be tested in node.

export const MAX_TAG = 40;

// utm values are typed by hand into ad dashboards, so they arrive in every
// spelling. Keep letters, digits and . _ -; everything else becomes '-'.
export function cleanTag(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_TAG);
  return s || null;
}

function first(v) {
  return Array.isArray(v) ? v[0] : v;
}

function get(params, key) {
  if (!params) return undefined;
  if (typeof params.get === 'function') return params.get(key) ?? undefined;
  return first(params[key]);
}

// From the landing page's query: utm_source / utm_campaign, or the short src /
// cmp we put into our own links. No tag at all is 'direct'.
export function sourceFromParams(params) {
  const source   = cleanTag(get(params, 'utm_source') ?? get(params, 'src')) || 'direct';
  const campaign = cleanTag(get(params, 'utm_campaign') ?? get(params, 'cmp'));
  return { source, campaign };
}

// The sign-up link, carrying the source along. 'direct' is not worth a param.
export function withSource(href, { source, campaign } = {}) {
  if (!source || source === 'direct') return href;
  const [path, query = ''] = href.split('?');
  const q = new URLSearchParams(query);
  q.set('src', source);
  if (campaign) q.set('cmp', campaign);
  return `${path}?${q.toString()}`;
}

// What the new account stores. Nothing when the visitor came directly.
export function sourceMetadata({ source, campaign } = {}) {
  if (!source || source === 'direct') return {};
  return campaign ? { signup_source: source, signup_campaign: campaign } : { signup_source: source };
}
