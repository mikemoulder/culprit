import assert from 'node:assert/strict';
import test from 'node:test';
import { clearedBecause, countTests, decideOutcome, failureRelevance, legacyOutcome, normalizeEvents, normalizeReport, parseFailures, sameFailure, type Observations } from './proof.js';
import type { InvestigationEvent, Report, TestRun } from './types.js';

// TAP shaped like real node:test output.
const tapFail = (test: string, name: string, code: string, error: string) => `TAP version 13
# Subtest: ${test}
not ok 1 - ${test}
  ---
  duration_ms: 1.2
  type: 'test'
  failureType: 'testCodeFailure'
  error: '${error}'
  code: '${code}'
  name: '${name}'
  ...
1..1
# tests 1
# pass 0
# fail 1
`;
const tapPass = (...tests: string[]) => `TAP version 13
${tests.map((t, i) => `# Subtest: ${t}\nok ${i + 1} - ${t}\n  ---\n  duration_ms: 1\n  ...`).join('\n')}
1..${tests.length}
# tests ${tests.length}
# pass ${tests.length}
# fail 0
`;

const NULL_TRIM = tapFail('quote without a code does not crash', 'TypeError', 'ERR_TEST_FAILURE', "Cannot read properties of null (reading ''trim'')");
const run = (sha: string, role: TestRun['role'], passed: boolean, output = passed ? tapPass('repro') : NULL_TRIM, extra: Partial<TestRun> = {}): TestRun =>
  ({ label: `repro ${role}`, sha, role, passed, durationMs: 5, output, ...extra });

const PROD = { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", stackFiles: ['src/discounts.js', 'src/checkout.js'] };
const REPRO = { path: 'test/culprit-repro.test.js', code: "import { quote } from '../src/checkout.js';\n" };

// The red-herring shape: P (healthy) <- A (bug) <- B (rename, the deploy).
const P = 'p'.repeat(40), A = 'a'.repeat(40), B = 'b'.repeat(40);
const base = (over: Partial<Observations> = {}): Observations => ({
  deploySha: B, suspectedSha: A, parentSha: P, order: [A, B], merges: false, production: PROD,
  pathFiles: ['src/discounts.js', 'src/checkout.js'], repro: REPRO,
  runs: [run(B, 'deploy', false), run(P, 'last_healthy', true), run(A, 'suspect', false), run(P, 'parent', true)],
  fixAttempted: false, ...over,
});

test('parseFailures reads name, code and message, and skips parent suites', () => {
  const out = `${NULL_TRIM}\nnot ok 2 - suite\n  ---\n  type: 'suite'\n  failureType: 'subtestsFailed'\n  error: '1 subtest failed'\n  ...`;
  assert.deepEqual(parseFailures(out), [{ test: 'quote without a code does not crash', name: 'TypeError', code: 'ERR_TEST_FAILURE', message: "Cannot read properties of null (reading 'trim')" }]);
});

test('relevance: the production error itself counts as same_error', () => {
  assert.equal(failureRelevance(run(A, 'suspect', false), PROD, REPRO, ['src/checkout.js']).kind, 'same_error');
});

test('relevance: an assertion on the failing path counts (rounding: PaymentError in production, AssertionError in the test)', () => {
  const prod = { name: 'PaymentError', code: 'invalid_amount', message: 'amount must be a positive integer in minor units, got 6475.2', stackFiles: ['src/payments.js', 'src/checkout.js'] };
  const r = run(A, 'suspect', false, tapFail('quote returns totalCents as an integer', 'AssertionError', 'ERR_ASSERTION', 'totalCents must be an integer, got 2753.74'));
  const rel = failureRelevance(r, prod, { path: 'test/culprit-repro.test.js', code: "import { quote } from '../src/checkout.js';" }, ['src/payments.js', 'src/checkout.js', 'src/pricing.js']);
  assert.equal(rel.kind, 'same_path');
  assert.match(rel.detail, /src\/checkout\.js/);
});

test('relevance: a crash in the test itself does not count', () => {
  const r = run(A, 'suspect', false, tapFail('x', 'ReferenceError', 'ERR_TEST_FAILURE', 'quotee is not defined'));
  assert.equal(failureRelevance(r, PROD, REPRO, ['src/checkout.js']).kind, null);
});

test('relevance: an assertion in a test that calls nothing on the failing path does not count', () => {
  const r = run(A, 'suspect', false, tapFail('x', 'AssertionError', 'ERR_ASSERTION', 'nope'));
  assert.equal(failureRelevance(r, PROD, { path: 'test/r.test.js', code: "import { x } from '../src/unrelated.js';" }, ['src/checkout.js']).kind, null);
});

test('gate: parent passes, suspect and deploy fail the same way -> cause_confirmed', () => {
  const o = decideOutcome(base());
  assert.equal(o.status, 'cause_confirmed');
  assert.equal(o.confirmedSha, A);
  assert.equal(o.fixReadiness, 'not_attempted');
  assert.equal(o.proof?.relevance, 'same_error');
});

test('gate: a flaky proof pair (suspect fails, then passes on rerun) is inconclusive', () => {
  const o = decideOutcome(base({ runs: [...base().runs, run(A, 'bisect', true)] }));
  assert.equal(o.status, 'inconclusive');
  assert.equal(o.confirmedSha, undefined);
  assert.match(o.reasons[0], /flaky/);
});

test('gate: a timed-out proof run is inconclusive with the reason', () => {
  const runs = base().runs.map((r) => (r.role === 'parent' ? { ...r, passed: false, timedOut: true, output: '[culprit] killed after 30000ms timeout' } : r));
  const o = decideOutcome(base({ runs }));
  assert.equal(o.status, 'inconclusive');
  assert.match(o.reasons[0], /timed out/);
});

test('gate: the parent was never run -> inconclusive, not confirmed', () => {
  const o = decideOutcome(base({ runs: base().runs.filter((r) => r.sha !== P) }));
  assert.equal(o.status, 'inconclusive');
  assert.match(o.reasons[0], /never run on the parent/);
});

test('gate: suspect and deploy failing differently is inconclusive', () => {
  const other = tapFail('quote without a code does not crash', 'RangeError', 'ERR_TEST_FAILURE', 'bad');
  const o = decideOutcome(base({ runs: base().runs.map((r) => (r.role === 'deploy' ? { ...r, output: other } : r)) }));
  assert.equal(o.status, 'inconclusive');
  assert.match(o.reasons[0], /fail differently/);
});

test('gate: suspect and deploy fail the same way, but for a reason unrelated to production -> inconclusive', () => {
  const unrelated = tapFail('quote without a code does not crash', 'ReferenceError', 'ERR_TEST_FAILURE', 'quotee is not defined');
  const o = decideOutcome(base({ runs: base().runs.map((r) => (!r.passed ? { ...r, output: unrelated } : r)) }));
  assert.equal(o.status, 'inconclusive');
  assert.match(o.reasons[0], /not in a way linked to the production error/);
});

test('gate: a non-zero exit with no failing case is not proof', () => {
  const o = decideOutcome(base({ runs: base().runs.map((r) => (!r.passed ? { ...r, output: '# tests 1\n# pass 1\n# fail 0' } : r)) }));
  assert.equal(o.status, 'inconclusive');
});

test('gate: no reproducing test -> correlated, never confirmed', () => {
  const o = decideOutcome(base({ repro: undefined, runs: [], reproNote: 'No valid reproducing test after 3 attempts.' }));
  assert.equal(o.status, 'correlated');
  assert.equal(o.confirmedSha, undefined);
  assert.equal(o.suspectedSha, A);
});

test('gate: bisect that could not narrow it down is inconclusive', () => {
  assert.equal(decideOutcome(base({ bisectNote: 'Bisect could not narrow…' })).status, 'inconclusive');
});

test('gate: failure after the suspect that passes again is non-monotonic', () => {
  const C = 'c'.repeat(40);
  const o = decideOutcome(base({ order: [A, C, B], runs: [...base().runs, run(C, 'bisect', true)] }));
  assert.equal(o.status, 'inconclusive');
  assert.match(o.reasons[0], /not monotonic/);
});

const SUITE = tapPass('a', 'b', 'c');
const fixRuns = (suite = tapPass('a', 'b', 'c', 'repro'), repro = true) => [
  run(B, 'baseline_suite', true, SUITE), run(B, 'clean_repro', repro, repro ? tapPass('repro') : NULL_TRIM, { patched: true }), run(B, 'clean_suite', true, suite, { patched: true }),
];

test('fix: clean-checkout repro and suite pass with every baseline test -> verified_fix', () => {
  const o = decideOutcome(base({ runs: [...base().runs, ...fixRuns()], fixAttempted: true, fix: { treeHash: 't'.repeat(40) } }));
  assert.equal(o.status, 'verified_fix');
  assert.equal(o.fixCheck?.baselineTests, 3);
  assert.equal(o.fixCheck?.suiteTests, 4);
});

test('fix: a suite that silently ran fewer tests is not verified', () => {
  const o = decideOutcome(base({ runs: [...base().runs, ...fixRuns(tapPass('a', 'repro'))], fixAttempted: true, fix: { treeHash: 't' } }));
  assert.equal(o.status, 'cause_confirmed');
  assert.equal(o.fixReadiness, 'unverified');
  assert.match(o.reasons.at(-1)!, /did not pass after it/);
});

test('fix: without a clean-checkout tree it is not verified', () => {
  const o = decideOutcome(base({ runs: [...base().runs, ...fixRuns()], fixAttempted: true, fix: {} }));
  assert.equal(o.fixReadiness, 'unverified');
});

test('evidence: the red-herring deploy failed, so it is cleared by chronology, never by a claimed pass', () => {
  const text = clearedBecause(B, A, P, [A, B], base().runs);
  assert.match(text, /fails at bbbbbbb too, but it already fails at its ancestor aaaaaaa/);
  assert.doesNotMatch(text, /passes/);
});

test('evidence: a commit that was never run is described as not run', () => {
  const C = 'c'.repeat(40);
  const text = clearedBecause(C, A, P, [A, C, B], base().runs);
  assert.match(text, /^Not run on its own/);
});

// alert_mxtlcngr, as saved before this change: the final hypotheses event claimed e61f7b3 passed.
test('legacy: alert_mxtlcngr is rebuilt from its runs and its fix is not called verified', () => {
  const t = (label: string, sha: string, passed: boolean): InvestigationEvent => ({ type: 'test_run', run: { label, sha, passed, durationMs: 1, output: passed ? tapPass('repro') : NULL_TRIM } });
  const events: InvestigationEvent[] = [
    { type: 'signatures', items: [{ key: 'k', name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", sampleStack: '', count: 13, firstSeen: '', lastSeen: '', releases: {}, routes: {}, stackFiles: ['src/discounts.js', 'src/checkout.js'] }] },
    t('repro on failing deploy', B, false), t('repro on last healthy deploy', P, true), t(`repro on ${A.slice(0, 7)} (bisect)`, A, false),
    t('repro on suspect', A, false), t('repro on parent', P, true), t('repro with fix', B, true), t('full suite with fix', B, true),
  ];
  const report = { alertId: 'alert_mxtlcngr', guiltySha: A, parentSha: P, deploySha: B, reproTest: { ...REPRO, failsOnGuilty: true }, fix: { diff: '', summary: '', verified: true } } as unknown as Report;
  const o = legacyOutcome(report, events);
  assert.equal(o.status, 'cause_confirmed');
  assert.equal(o.fixReadiness, 'unverified');
  assert.equal(o.legacy, true);

  // Its saved false sentence is replaced on load by one built from the recorded runs.
  const saved = { id: 'h3', kind: 'code_change' as const, title: 'rename', rationale: '', suspectSha: B, status: 'eliminated' as const,
    evidence: [{ kind: 'test' as const, summary: `Bisect: repro test passes with ${B.slice(0, 7)} applied, so it is not the cause`, supports: false }] };
  const fixed = normalizeEvents([...events, { type: 'hypothesis', item: saved }], normalizeReport({ ...report, timeline: [], hypotheses: [] }, events));
  const text = (fixed.at(-1) as Extract<InvestigationEvent, { type: 'hypothesis' }>).item.evidence[0].summary;
  assert.match(text, /fails at bbbbbbb too, but it already fails at its ancestor aaaaaaa/);
  assert.match(text, /corrected on load/);
});

test('sameFailure ignores differing values but not differing error kinds', () => {
  const a = run(A, 'suspect', false, tapFail('t', 'AssertionError', 'ERR_ASSERTION', 'got 1.5'));
  const b = run(B, 'deploy', false, tapFail('t', 'AssertionError', 'ERR_ASSERTION', 'got 2.25'));
  assert.ok(sameFailure(a, b));
  assert.ok(!sameFailure(a, run(B, 'deploy', false, tapFail('t', 'TypeError', 'ERR_TEST_FAILURE', 'x'))));
});

test('countTests adds up every TAP stream, e.g. a node:test repro file run by another runner inside the same suite', () => {
  const mixed = 'TAP version 13\nok 1 - repro\n1..1\n# tests 1\n# pass 1\nTAP version 13\n# bigint\nok 1 - a\nok 2 - b\n1..2\n# tests 2\n# pass  2\n';
  assert.equal(countTests(mixed), 3);
  assert.equal(countTests('ok 1 - x\n1..1\n# tests 1\n'), 1);
  assert.equal(countTests('not finished'), null);
});
