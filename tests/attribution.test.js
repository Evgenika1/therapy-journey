import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cleanTag, sourceFromParams, withSource, sourceMetadata, isBot, MAX_TAG } from '../src/lib/attribution.js';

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

test('robots are not counted as visits', () => {
  const bots = [
    'AdsBot-Google (+http://www.google.com/adsbot.html)',
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
    'Mediapartners-Google',
    'Google-Adwords-Instant (+http://www.google.com/adsbot.html)',
    'facebookexternalhit/1.1',
    'Slackbot-LinkExpanding 1.0',
    'WhatsApp/2.23',
    'Mozilla/5.0 (Windows NT 10.0) Chrome-Lighthouse',
    'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/120.0 Safari/537.36',
    'Mozilla/5.0 (compatible; redditbot/1.0)',
    'curl/8.4.0',
    'python-requests/2.31',
    'vercel-screenshot/1.0',
    '',
    undefined,
  ];
  for (const ua of bots) assert.equal(isBot(ua), true, String(ua));
  const people = [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  ];
  for (const ua of people) assert.equal(isBot(ua), false, ua);
});
