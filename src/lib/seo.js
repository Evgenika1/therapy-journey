// What search engines see: the site's address, whether a request to "/" comes
// from someone signed in, and the structured data on the landing page.
//
// No React and no Supabase, so it can be tested in node.

export const SITE_URL = 'https://www.kevi.online';

// Pages worth finding in a search: the landing page and the legal pages. The
// app itself sits behind sign-in and has nothing to show a crawler.
export const INDEXABLE_PATHS = ['/welcome', '/privacy', '/terms'];

// App pages a crawler should not spend time on: they all send a signed-out
// visitor to /auth anyway. /api is never a page.
export const DISALLOWED_PATHS = [
  '/api/', '/admin', '/account', '/ai-chat', '/billing', '/diary', '/emotions',
  '/homework', '/journals', '/patterns', '/sessions', '/auth/confirm',
];

// @supabase/ssr keeps the session in a cookie named sb-<project>-auth-token,
// split into .0, .1 … when it is long. The PKCE "-code-verifier" cookie is set
// before sign-in finishes, so it does not count.
const AUTH_COOKIE = /^sb-.+-auth-token(\.\d+)?$/;

export function hasAuthCookie(names) {
  return Array.from(names ?? []).some(n => AUTH_COOKIE.test(String(n)));
}

// schema.org data for the landing page: what Kevi is, its prices, and the FAQ
// that is already on the page. Only text the visitor can also read there.
export function landingStructuredData({ plans, planOrder, freeTrialMinutes, faq, description }) {
  const offers = [
    {
      '@type': 'Offer',
      name: `Free trial (${freeTrialMinutes} minutes)`,
      price: '0',
      priceCurrency: 'EUR',
    },
    ...planOrder.map(id => ({
      '@type': 'Offer',
      name: `${plans[id].name}: ${plans[id].sessions} sessions a month`,
      price: String(plans[id].priceEur),
      priceCurrency: 'EUR',
    })),
  ];
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: 'Kevi',
      url: `${SITE_URL}/welcome`,
      description,
      applicationCategory: 'HealthApplication',
      operatingSystem: 'Web browser',
      offers,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: faq.map(([q, a]) => ({
        '@type': 'Question',
        name: q,
        acceptedAnswer: { '@type': 'Answer', text: a },
      })),
    },
  ];
}

// JSON inside a <script> tag: "<" is escaped so no answer text can close the tag.
export function jsonLdString(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
