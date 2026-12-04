import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cleanTag, sourceFromParams, withSource, sourceMetadata, MAX_TAG } from '../src/lib/attribution.js';

test('tags are tidied into one spelling', () => {
  assert.equal(cleanTag('Reddit'), 'reddit');
  assert.equal(cleanTag('  ADHD Women / Dec '), 'adhd-women-dec');
  assert.equal(cleanTag('meta_ads.v2'), 'meta_ads.v2');
  assert.equal(cleanTag('<script>'), 'script');
  assert.equal(cleanTag(''), null);
  assert.equal(cleanTag('///'), null);
  assert.equal(cleanTag(undefined), null);
  assert.equal(cleanTag('x'.repeat(100)).length, MAX_TAG);
});

test('the source comes from utm, then our own src, else direct', () => {
  assert.deepEqual(sourceFromParams({ utm_source: 'Reddit', utm_campaign: 'adhd1' }), { source: 'reddit', campaign: 'adhd1' });
  assert.deepEqual(sourceFromParams(new URLSearchParams('src=reddit&cmp=adhd1')), { source: 'reddit', campaign: 'adhd1' });
  assert.deepEqual(sourceFromParams({}), { source: 'direct', campaign: null });
  assert.deepEqual(sourceFromParams(undefined), { source: 'direct', campaign: null });
  assert.deepEqual(sourceFromParams({ utm_source: ['a', 'b'] }), { source: 'a', campaign: null });
});

test('the sign-up link carries the source, and direct adds nothing', () => {
  assert.equal(withSource('/auth?mode=signup', { source: 'reddit', campaign: 'adhd1' }), '/auth?mode=signup&src=reddit&cmp=adhd1');
  assert.equal(withSource('/auth?mode=signup', { source: 'reddit', campaign: null }), '/auth?mode=signup&src=reddit');
  assert.equal(withSource('/auth?mode=signup', { source: 'direct' }), '/auth?mode=signup');
  assert.equal(withSource('/auth', { source: 'x' }), '/auth?src=x');
});

test('a new account stores only the source and campaign', () => {
  assert.deepEqual(sourceMetadata({ source: 'reddit', campaign: 'adhd1' }), { signup_source: 'reddit', signup_campaign: 'adhd1' });
  assert.deepEqual(sourceMetadata({ source: 'reddit', campaign: null }), { signup_source: 'reddit' });
  assert.deepEqual(sourceMetadata({ source: 'direct' }), {});
  assert.deepEqual(sourceMetadata(), {});
});
