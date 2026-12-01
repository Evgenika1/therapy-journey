// Dictation must never wipe what was typed, and must never run anywhere but on
// the device: the mic is offered only when the browser can promise that.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  recognitionCtor, supportsLocal, localStatus, installLocal, forceLocal,
  LANGS, defaultLang, pickLang, appendText, readResults, liveValue, errorState,
} from '../src/lib/voiceInput.js';

const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });

test('dictation is added after the typed text, never instead of it', () => {
  assert.equal(appendText('I felt', 'tired today'), 'I felt tired today');
  assert.equal(appendText('First line\n', 'second'), 'First line\nsecond');
  assert.equal(appendText('', '  hello  '), 'hello');
  assert.equal(appendText('kept', ''), 'kept');
  assert.equal(appendText('kept', '   '), 'kept');
});

test('final and interim results are kept apart', () => {
  const list = [result('I talked', true), result(' about mum', true), result('and then', false)];
  assert.deepEqual(readResults(list), { final: 'I talked about mum', interim: 'and then' });
  assert.deepEqual(readResults(undefined), { final: '', interim: '' });
});

test('the live value shows typed text, then heard text, interim included', () => {
  const list = [result('slept badly', true), result('again', false)];
  assert.equal(liveValue('Monday:', list), 'Monday: slept badly again');
  assert.equal(liveValue('Monday:', []), 'Monday:');
});

// Chrome's on-device recognizer hears 'ru-RU' but never returns text or ends;
// plain 'ru' works. Checked live in Chrome 157, 2026-12-01.
test('Russian is asked for as plain ru, the code that actually returns text', () => {
  assert.ok(LANGS.some(l => l.code === 'ru'));
  assert.ok(!LANGS.some(l => l.code === 'ru-RU'));
});

test('the browser language picks Russian or English', () => {
  assert.equal(defaultLang(['ru-RU', 'en']), 'ru');
  assert.equal(defaultLang(['ru']), 'ru');
  assert.equal(defaultLang(['nl-NL', 'ru']), 'en-US');
  assert.equal(defaultLang([]), 'en-US');
});

test('a saved language wins only while it is still available', () => {
  assert.equal(pickLang(['en-US', 'ru'], 'ru', ['en']), 'ru');
  assert.equal(pickLang(['en-US'], 'ru', ['ru']), 'en-US');
  assert.equal(pickLang(['ru'], null, ['en']), 'ru');
  // a choice saved by the first version, under the code that never worked
  assert.equal(pickLang(['en-US', 'ru'], 'ru-RU', ['en']), 'en-US');
  assert.equal(pickLang([], 'en-US', ['en']), null);
});

test('no recognizer, no mic', () => {
  assert.equal(recognitionCtor(undefined), null);
  assert.equal(recognitionCtor({}), null);
  const C = function () {};
  assert.equal(recognitionCtor({ webkitSpeechRecognition: C }), C);
});

test('a recognizer that cannot promise on-device is treated as unavailable', async () => {
  const cloudOnly = function () {};
  assert.equal(supportsLocal(cloudOnly), false);
  assert.equal(await localStatus(cloudOnly, 'en-US'), 'unavailable');
});

test('on-device status is read from the spec API and the older draft', async () => {
  const spec = function () {};
  let asked;
  spec.available = async (opts) => { asked = opts; return 'downloadable'; };
  assert.equal(await localStatus(spec, 'ru-RU'), 'downloadable');
  assert.deepEqual(asked, { langs: ['ru-RU'], processLocally: true });

  const draft = function () {};
  draft.availableOnDevice = async () => 'available';
  assert.equal(await localStatus(draft, 'en-US'), 'available');
});

test('odd answers and errors read as unavailable', async () => {
  const weird = function () {};
  weird.available = async () => 'maybe';
  assert.equal(await localStatus(weird, 'en-US'), 'unavailable');
  const broken = function () {};
  broken.available = async () => { throw new Error('nope'); };
  assert.equal(await localStatus(broken, 'en-US'), 'unavailable');
});

test('installing the language pack asks for local processing', async () => {
  const C = function () {};
  let asked;
  C.install = async (opts) => { asked = opts; return true; };
  assert.equal(await installLocal(C, 'ru-RU'), true);
  assert.deepEqual(asked, { langs: ['ru-RU'], processLocally: true });
  assert.equal(await installLocal(function () {}, 'ru-RU'), false);
});

test('a recognizer is only started once it is forced on-device', () => {
  const spec = { processLocally: false };
  assert.equal(forceLocal(spec), true);
  assert.equal(spec.processLocally, true);
  const draft = { mode: 'cloud' };
  assert.equal(forceLocal(draft), true);
  assert.equal(draft.mode, 'ondevice-only');
  assert.equal(forceLocal({}), false);
  assert.equal(forceLocal(null), false);
});

test('a refused microphone disables the button; other errors do not', () => {
  assert.equal(errorState('not-allowed'), 'denied');
  assert.equal(errorState('service-not-allowed'), 'denied');
  assert.equal(errorState('language-not-supported'), 'unavailable');
  assert.equal(errorState('no-speech'), null);
  assert.equal(errorState('network'), null);
});
