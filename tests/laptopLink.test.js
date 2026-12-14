import { test } from 'node:test';
import assert from 'node:assert/strict';

import { laptopLinkWait } from '../src/lib/laptopLink.js';

const now = new Date('2026-12-14T12:00:00Z');

test('the first link can always be sent', () => {
  assert.equal(laptopLinkWait(undefined, now), 0);
  assert.equal(laptopLinkWait(null, now), 0);
  assert.equal(laptopLinkWait('not a date', now), 0);
});

test('another link waits ten minutes after the last one', () => {
  assert.equal(laptopLinkWait('2026-12-14T11:58:00Z', now), 8 * 60);
  assert.equal(laptopLinkWait('2026-12-14T11:50:00Z', now), 0);
  assert.equal(laptopLinkWait('2026-12-14T11:30:00Z', now), 0);
});
