import assert from 'node:assert/strict';
import test from 'node:test';
import { activityByStep } from './activity.js';
import type { LlmCall, TestRun } from './types.js';

const call = (purpose: string, servedModel: string, ms: number, p = 100, c = 50): LlmCall => ({ purpose, requestedModel: 'auto', servedModel, ms, promptTokens: p, completionTokens: c });
const run = (label: string, ms: number, extra: Partial<TestRun> = {}): TestRun => ({ label, sha: 'a', passed: true, durationMs: ms, output: '', ...extra });

test('model calls and test runs are grouped by step, with retries and hedges counted and model time kept apart from test time', () => {
  const rows = activityByStep(
    [call('propose hypotheses', 'glm-5p3', 3000), call('write repro test (attempt 1)', 'flash', 1700), call('write repro test (attempt 1, hedge)', 'flash', 1900),
      call('write fix (attempt 1)', 'flash', 1500), call('write fix (attempt 1) (retry: truncated)', 'flash', 2500), call('write root cause summary', 'glm-5p3-flash', 1400)],
    [run('repro on suspect', 200, { role: 'suspect' }), run('repro on parent', 180, { role: 'parent' }), run('bisect step', 150, { role: 'bisect' }),
      run('full suite on failing deploy (baseline)', 900, { role: 'baseline_suite' }), run('repro with candidate fix', 210, { patched: true })],
    { hypotheses: { start: 0, end: 3100 }, reproduce: { start: 3100, end: 6000 } },
  );
  const by = Object.fromEntries(rows.map((r) => [r.step, r]));
  assert.deepEqual(by.hypotheses.models, ['glm-5p3']);
  assert.equal(by.hypotheses.wallMs, 3100);
  assert.equal(by.reproduce.calls, 2);
  assert.equal(by.reproduce.hedges, 1);
  assert.equal(by.reproduce.modelMs, 3600);
  assert.equal(by.reproduce.testRuns, 2);
  assert.equal(by.reproduce.testMs, 380);
  assert.equal(by.bisect.testMs, 150);
  assert.equal(by.fix.retries, 1);
  assert.equal(by.fix.testMs, 1110);
  assert.equal(by.fix.tokensOut, 100);
  assert.equal(by.report.calls, 1);
  const total = rows.find((r) => r.step === 'total')!;
  assert.equal(total.modelMs, 12000);
  assert.equal(total.testMs, 1640);
  assert.equal(total.calls, 6);
});
