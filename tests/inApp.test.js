import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appPlatform, canSellInApp } from '../src/lib/inApp.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

test('a browser is not the app', () => {
  assert.equal(appPlatform(IPHONE), null);
  assert.equal(appPlatform(ANDROID), null);
  assert.equal(appPlatform(undefined), null);
});

test('the app is recognised by its user agent marker', () => {
  assert.equal(appPlatform(`${IPHONE} KeviApp/1.0`), 'ios');
  assert.equal(appPlatform(`${ANDROID} KeviApp/1.0`), 'android');
});

test('plans are sold everywhere except the iOS app', () => {
  assert.equal(canSellInApp(null), true);
  assert.equal(canSellInApp('android'), true);
  assert.equal(canSellInApp('ios'), false);
});
