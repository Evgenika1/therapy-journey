import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pickFeedbackRecipients } from '../src/lib/feedbackAsk.js';

const now = new Date('2026-12-20T12:00:00Z');
const at = (h) => new Date(now.getTime() - h * 3600 * 1000).toISOString();

test('asks the day after the second session, not before', () => {
  const sessions = [
    { user_id: 'a', created_at: at(72) }, { user_id: 'a', created_at: at(30) }, // 2nd 30 h ago → ask
    { user_id: 'b', created_at: at(72) }, { user_id: 'b', created_at: at(5) },  // 2nd 5 h ago → not yet
    { user_id: 'c', created_at: at(30) },                                         // only one session
  ];
  assert.deepEqual(pickFeedbackRecipients(sessions, now), ['a']);
});

test('order of rows does not matter, and later sessions do not move the date', () => {
  const sessions = [
    { user_id: 'a', created_at: at(2) }, { user_id: 'a', created_at: at(48) }, { user_id: 'a', created_at: at(100) },
  ];
  assert.deepEqual(pickFeedbackRecipients(sessions, now), ['a']); // 2nd was 48 h ago
});

test('a second session more than 14 days ago is too late to ask about', () => {
  const sessions = [{ user_id: 'a', created_at: at(24 * 20) }, { user_id: 'a', created_at: at(24 * 15) }];
  assert.deepEqual(pickFeedbackRecipients(sessions, now), []);
});

test('deleted sessions do not count', () => {
  const sessions = [
    { user_id: 'a', created_at: at(72) }, { user_id: 'a', created_at: at(30), deleted_at: at(29) },
  ];
  assert.deepEqual(pickFeedbackRecipients(sessions, now), []);
});

test('bad rows are ignored', () => {
  assert.deepEqual(pickFeedbackRecipients([null, { user_id: 'a' }, { created_at: at(30) }], now), []);
  assert.deepEqual(pickFeedbackRecipients(undefined, now), []);
});
