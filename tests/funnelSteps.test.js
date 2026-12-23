import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FUNNEL_STEPS, countStep } from '../src/lib/funnelSteps.js';

test('every step is allowed by migration 030, and nothing more', () => {
  const sql = readFileSync(new URL('../supabase/migrations/030_funnel_steps.sql', import.meta.url), 'utf8');
  const listed = [...sql.match(/NOT IN \(([\s\S]*?)\)/)[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  assert.deepEqual([...listed].sort(), [...FUNNEL_STEPS].sort());
});

test('countStep sends the step with the source from the link', async () => {
  const calls = [];
  const sb = { rpc: (fn, args) => { calls.push([fn, args]); return Promise.resolve({ error: null }); } };
  countStep(sb, 'signup_view', '?mode=signup&src=Reddit&cmp=coaching');
  countStep(sb, 'signup_submit', '?mode=signup');
  countStep(sb, 'made_up', '');
  assert.deepEqual(calls, [
    ['count_funnel_step', { p_step: 'signup_view', p_source: 'reddit', p_campaign: 'coaching' }],
    ['count_funnel_step', { p_step: 'signup_submit', p_source: 'direct', p_campaign: null }],
  ]);
});

test('a throwing or failing client never breaks the form', () => {
  assert.doesNotThrow(() => countStep({ rpc: () => { throw new Error('x'); } }, 'signup_view', ''));
  assert.doesNotThrow(() => countStep({ rpc: () => Promise.reject(new Error('x')) }, 'signup_view', ''));
  assert.doesNotThrow(() => countStep(null, 'signup_view', ''));
});
