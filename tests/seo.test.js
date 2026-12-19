import { test } from 'node:test';
import assert from 'node:assert/strict';

import { hasAuthCookie, landingStructuredData, jsonLdString, INDEXABLE_PATHS, DISALLOWED_PATHS } from '../src/lib/seo.js';
import { PLANS, PLAN_ORDER, FREE_TRIAL_MINUTES } from '../src/lib/plans.js';
import { isPublicPath } from '../src/lib/publicPaths.js';

test('a Supabase session cookie, whole or split, counts as signed in', () => {
  assert.equal(hasAuthCookie(['sb-abcd-auth-token']), true);
  assert.equal(hasAuthCookie(['theme', 'sb-abcd-auth-token.0', 'sb-abcd-auth-token.1']), true);
});

test('no cookie, other cookies or only the PKCE verifier is signed out', () => {
  assert.equal(hasAuthCookie([]), false);
  assert.equal(hasAuthCookie(undefined), false);
  assert.equal(hasAuthCookie(['theme', '_ga']), false);
  assert.equal(hasAuthCookie(['sb-abcd-auth-token-code-verifier']), false);
});

test('the sitemap lists only pages a signed-out visitor can open', () => {
  for (const p of INDEXABLE_PATHS) assert.equal(isPublicPath(p), true, p);
  for (const p of DISALLOWED_PATHS) assert.equal(INDEXABLE_PATHS.includes(p), false, p);
});

test('structured data carries the free trial, every plan and the FAQ', () => {
  const faq = [['Q1?', 'A1'], ['Q2?', 'A2']];
  const [app, faqPage] = landingStructuredData({
    plans: PLANS, planOrder: PLAN_ORDER, freeTrialMinutes: FREE_TRIAL_MINUTES, faq, description: 'd',
  });
  assert.equal(app.offers.length, 1 + PLAN_ORDER.length);
  assert.equal(app.offers[0].price, '0');
  assert.deepEqual(app.offers.slice(1).map(o => o.price), PLAN_ORDER.map(id => String(PLANS[id].priceEur)));
  assert.equal(faqPage.mainEntity.length, 2);
  assert.equal(faqPage.mainEntity[1].acceptedAnswer.text, 'A2');
});

test('JSON-LD text cannot close its script tag', () => {
  const s = jsonLdString({ a: '</script><script>alert(1)</script>' });
  assert.equal(s.includes('</script>'), false);
  assert.deepEqual(JSON.parse(s), { a: '</script><script>alert(1)</script>' });
});
