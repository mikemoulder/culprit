import assert from 'node:assert/strict';
import test from 'node:test';
import { onlyOnReleases } from './investigate.js';

test('one release that is the commit itself', () => {
  assert.equal(onlyOnReleases(['dd9fe43'], undefined, '775cbbd'), 'Errors appear only on release dd9fe43, which is this commit; none on 775cbbd');
});

test('one release that first shipped the commit', () => {
  assert.equal(onlyOnReleases(['368d854'], { sha: '791297b', firstShipped: '368d854' }, '54435f6'),
    'Errors appear only on release 368d854, which contains 791297b (first shipped in 368d854); none on 54435f6');
});

test('several releases', () => {
  assert.equal(onlyOnReleases(['a1b2c3d', 'e4f5a6b'], { sha: '791297b', firstShipped: 'a1b2c3d' }, '54435f6'),
    'Errors appear only on releases a1b2c3d, e4f5a6b, all of which contain 791297b (first shipped in a1b2c3d); none on 54435f6');
  assert.equal(onlyOnReleases(['a1b2c3d', 'e4f5a6b'], undefined), 'Errors appear only on releases a1b2c3d, e4f5a6b, all of which contain this commit; no earlier release to compare');
});

test('the PR body leads with the proven outcome and labels the model summary', async () => {
  const { prBody } = await import('./github.js');
  const run = (sha: string, passed: boolean) => ({ sha, passed });
  const r = {
    alertId: 'alert_x', rootCause: 'The model says something.', durationMs: 12000, suspectSubject: 'discounts: normalize codes', suspectAuthor: 'Lena Fischer',
    outcome: {
      status: 'verified_fix', headline: '791297b caused it. A fix passes the repro test and the full suite on a clean checkout.', confirmedSha: '791297bffff', causeConfidence: 'high', reasons: [],
      proof: { parent: run('54435f6', true), suspect: run('791297b', false), deploy: run('368d854', false), relevanceDetail: 'same error' },
      fixCheck: { baseline: run('368d854', true), repro: run('368d854', true), suite: run('368d854', true), baselineTests: 17, suiteTests: 18, treeHash: 'abc' },
    },
    hypotheses: [], timeline: [], reproTest: { path: 'test/culprit-repro.test.js' }, fix: { summary: 'restore the guard' },
  } as unknown as import('./types.js').Report;
  const body = prBody(r);
  const lead = body.indexOf(r.outcome.headline), model = body.indexOf("Model's summary (written by the model from the recorded facts):** The model says something.");
  assert.ok(lead > 0 && model > lead, body.slice(0, 400));
});
