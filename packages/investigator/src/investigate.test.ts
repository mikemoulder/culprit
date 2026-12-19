import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test as plainTest } from 'node:test';
import { buildPrTree } from './github.js';
import { BUG, FIXED, REPRO, ROOT, fix, makeEarlierRepo, makeRepo, run } from './testkit.js';
import { CLAIM } from './claims.js';
import type { InvestigationEvent } from './types.js';

/**
 * End to end on a real git repo with real test runs; only the model is fake.
 * The repo is the red-herring incident in miniature: a discounts change crashes on null codes,
 * and a harmless catalog change ships after it in the same deploy.
 */

describe('investigate, end to end', { concurrency: true }, () => {
const test = plainTest;
test('red herring: verified fix, evidence matches the recorded runs, replay keeps its chronology, PR tree matches', async () => {
  const c = makeRepo();
  const { report, events } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  const o = report.outcome;
  assert.equal(o.status, 'verified_fix', o.reasons.join('\n'));
  assert.equal(o.confirmedSha, c.bug);
  assert.equal(o.parentSha, c.healthy);
  assert.equal(o.proof?.relevance, 'same_error');

  // The rename is cleared by chronology from the runs that were made, never by a pass that did not happen.
  const rename = report.hypotheses.find((h) => h.suspectSha === c.deploy)!;
  assert.equal(rename.status, 'eliminated');
  const why = rename.evidence.find((e) => e.kind === 'test')!.summary;
  const deployRuns = report.proofRuns!.filter((r) => r.sha === c.deploy && !r.patched && r.role !== 'baseline_suite');
  assert.ok(deployRuns.length > 0 && deployRuns.every((r) => !r.passed));
  assert.match(why, new RegExp(`fails at ${c.deploy.slice(0, 7)} too, but it already fails at its ancestor ${c.bug.slice(0, 7)}`));
  assert.doesNotMatch(why, /passes/);

  // Bisect reports the runs it made.
  const bisectRuns = events.filter((e) => e.type === 'test_run' && e.run.role === 'bisect').length;
  const detail = events.find((e) => e.type === 'step' && e.step === 'bisect' && e.status === 'done') as Extract<InvestigationEvent, { type: 'step' }>;
  assert.match(detail.detail!, new RegExp(`${bisectRuns} test runs?`));

  // Replay chronology: the first hypotheses event still shows every hypothesis open.
  const first = events.find((e) => e.type === 'hypotheses') as Extract<InvestigationEvent, { type: 'hypotheses' }>;
  assert.ok(first.items.every((h) => h.status === 'open' && h.evidence.length === 0));

  // The PR is built from the exported patch and must land on the verified tree.
  const wt = join(c.dir, 'pr');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt, c.deploy], { cwd: c.repo });
  assert.equal(buildPrTree(wt, report), o.fixCheck!.treeHash);
});

test('a fix that edits a test or package.json is rejected with feedback and never run', async () => {
  const c = makeRepo();
  const bad = fix({ 'src/discounts.js': FIXED, 'test/checkout.test.js': '// gutted\n', 'package.json': '{}\n' });
  const { report, llm, events } = await run(c, { 'write fix': (k) => (k <= 2 ? bad : fix({ 'src/discounts.js': FIXED })) });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.deepEqual(report.fix?.files, ['src/discounts.js']);
  assert.doesNotMatch(report.fix!.diff, /test\/checkout|package\.json/);
  assert.match(llm.prompts['write fix'][2], /test\/checkout\.test\.js \(tests may not change\)/);
  // Rejected candidates are not run at all.
  assert.equal(events.filter((e) => e.type === 'test_run' && e.run.label.includes('candidate')).length, 2);
});

test('a fix with a ../ path is rejected and nothing is written outside the checkout', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': (k) => (k <= 2 ? fix({ '../../escaped.js': 'pwned\n', 'src/discounts.js': FIXED }) : fix({ 'src/discounts.js': FIXED })) });
  assert.equal(report.outcome.status, 'verified_fix');
  for (const p of [join(c.dir, 'escaped.js'), join(c.dir, 'work', 'escaped.js'), join(ROOT, 'escaped.js')]) assert.equal(existsSync(p), false, p);
});

test('a fix that adds a new file carries it in the patch and passes the clean-checkout check', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': fix({
    'src/codes.js': 'export const clean = (code) => (code == null ? null : String(code).trim().toUpperCase());\n',
    'src/discounts.js': "import { clean } from './codes.js';\nexport function normalize(code) {\n  return clean(code);\n}\n",
  }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  assert.match(report.fix!.diff, /new file mode[\s\S]*src\/codes\.js|src\/codes\.js[\s\S]*new file mode/);
});

test('an invalid repro test is rejected with feedback, then a valid one is accepted', async () => {
  const c = makeRepo();
  const broken = "```js\nimport test from 'node:test';\ntest('x', () => { this is not js });\n```";
  const { report, llm } = await run(c, { 'write repro test': (k) => (k <= 2 ? broken : REPRO), 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.match(llm.prompts['write repro test'][2], /invalid: the test file has a syntax error/);
});

test('a repro test that fails for an unrelated reason is not accepted as proof', async () => {
  const c = makeRepo();
  // Fails on the deploy only because the harmless catalog change added an item: an assertion off the failing stack.
  const unrelated = "```js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { items } from '../src/catalog.js';\ntest('beanie is not listed yet', () => assert.equal(items.beanie, undefined));\n```";
  const { report } = await run(c, { 'write repro test': unrelated });
  assert.equal(report.outcome.status, 'correlated');
  assert.equal(report.outcome.confirmedSha, undefined);
  assert.equal(report.fix, undefined);
  assert.ok(!report.hypotheses.some((h) => h.status === 'confirmed'));
});

test('when the summary model fails, the verified result stands with a factual summary', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }), 'write root cause summary': () => { throw new Error('503 from the model'); } });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.equal(report.rootCauseDeterministic, true);
  assert.match(report.rootCause, new RegExp(`caused by ${c.bug.slice(0, 7)}`));
});

test('model outage while proposing hypotheses: deterministic candidates carry the case to a verified fix', async () => {
  const c = makeRepo();
  const { report } = await run(c, { 'propose hypotheses': () => { throw new Error('502 from the model'); }, 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  assert.equal(report.outcome.confirmedSha, c.bug);
});

test('model outage while writing the repro test: the case ends correlated, with the reason', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write repro test': () => { throw new Error('connection reset'); } });
  assert.equal(report.outcome.status, 'correlated');
  assert.match(report.outcome.reasons[0], /model was unavailable.*connection reset/i);
  assert.equal(report.fix, undefined);
});

test('logs with no server errors still end in a report', async () => {
  const c = makeRepo({ errors: false });
  const { report, events } = await run(c, {});
  assert.equal(report.outcome.status, 'inconclusive');
  assert.match(report.outcome.reasons[0], /no server errors/i);
  assert.ok(events.some((e) => e.type === 'report'));
});

test('single suspect: the accepted pair is rerun in fresh checkouts', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  const at = (sha: string) => report.proofRuns!.filter((r) => r.sha === sha && !r.patched && r.role !== 'baseline_suite').length;
  assert.equal(at(c.bug), 2);
  assert.equal(at(c.healthy), 2);
});

// What this covers: with both lanes started at once and both producing a valid repro test, exactly one
// test's runs end up in the proof. What it does NOT cover: the race fixed in a9db4e3, where a losing
// lane finished its runs before the winner was chosen and tagged them as proof. That window is too
// narrow to hit on demand, so this test also passes on the code before the fix. The fix is guarded by
// structure instead: lanes return their runs untagged, and roles are given only after hedged() picks
// a winner (see "Roles are given only after a winner is chosen" in reproduce).
test('only the winning lane becomes proof, even when both lanes finish together', async () => {
  const c = makeRepo({ rename: false });
  const other = REPRO.replace("quote without a discount code does not crash", "a null code is treated as no code");
  const { report } = await run(c, { 'write repro test': (_k, o) => (o.purpose.includes('hedge') ? other : REPRO), 'write fix': fix({ 'src/discounts.js': FIXED }) }, { hedgeMs: 0 });
  const names = new Set(report.proofRuns!.filter((r) => !r.passed && !r.patched).flatMap((r) => [...r.output.matchAll(/not ok \d+ - (.*)/g)].map((m) => m[1])));
  assert.equal(names.size, 1, [...names].join(' | '));
});

test('model outage while writing the fix is reported as an outage, not as failed candidates', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': () => { throw new Error('503 overloaded'); } });
  assert.equal(report.outcome.status, 'cause_confirmed');
  const why = report.outcome.reasons.at(-1)!;
  assert.match(why, /model was unavailable while writing a fix.*503 overloaded/i);
  assert.match(why, /no candidate fix was tested/i);
  assert.doesNotMatch(why, /in 3 attempts/);
});

test('a model error in one repro attempt does not read as an outage when later attempts ran and were invalid', async () => {
  const c = makeRepo({ rename: false });
  const broken = "```js\nimport test from 'node:test';\ntest('x', () => { this is not js });\n```";
  const { report } = await run(c, { 'write repro test': (k) => { if (k === 1) throw new Error('timeout'); return broken; } });
  assert.equal(report.outcome.status, 'correlated');
  assert.match(report.outcome.reasons[0], /no valid reproducing test/i);
  assert.match(report.outcome.reasons[0], /tested/);
  assert.doesNotMatch(report.outcome.reasons[0], /^The model was unavailable/);
});

test('a crash after the cause is proven keeps the proven outcome, timeline and hypotheses', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) }, {}, (e) => {
    if (e.type === 'artifact' && e.name === 'fix_diff') throw new Error('disk full');
  });
  assert.equal(report.outcome.status, 'verified_fix');
  assert.equal(report.outcome.confirmedSha, c.bug);
  assert.ok(report.timeline.length > 0 && report.hypotheses.length > 0);
  assert.match(report.outcome.reasons.at(-1)!, /stopped.*disk full/);
  assert.ok(report.fix && report.reproTest);
});

test('innocent deploy during a payment outage: no confirmed commit, no fix, the outage named with next checks', async () => {
  const c = makeRepo({ outage: true });
  const hyps = JSON.stringify({ hypotheses: [
    { kind: 'code_change', title: 'checkout change broke payments', rationale: 'deploy timing', suspectSha: c.bug.slice(0, 7) },
    { kind: 'infrastructure', title: 'payment provider outage', rationale: 'upstream 503s' },
  ] });
  const { report, llm } = await run(c, { 'propose hypotheses': hyps });
  const o = report.outcome;
  assert.equal(o.status, 'inconclusive', o.reasons.join('\n'));
  assert.equal(o.confirmedSha, undefined);
  assert.equal(report.fix, undefined);
  assert.equal(o.leading?.kind, 'infrastructure');
  assert.ok((o.nextChecks ?? []).length > 0);
  assert.match(o.reasons.join('\n'), /ruled out.*previous release/i);
  assert.equal(llm.prompts['write fix'], undefined);
});

test('unknown release: the case is still worked, the gap is stated and confidence is capped', async () => {
  const c = makeRepo({ rename: false, release: 'deadbee' });
  const { report } = await run(c, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.confirmedSha, c.bug);
  assert.equal(report.outcome.causeConfidence, 'medium');
  assert.match(report.outcome.reasons.join('\n'), /no deploy record/);
});

test('a fix sent as search/replace edits is applied and verified like a whole-file fix', async () => {
  const c = makeRepo({ rename: false });
  const edit = "Guard null.\nEDIT: src/discounts.js\n<<<<<<< SEARCH\nexport function normalize(code) {\n=======\nexport function normalize(code) {\n  if (code == null) return null;\n>>>>>>> REPLACE\n";
  const { report } = await run(c, { 'write fix': edit });
  assert.equal(report.outcome.status, 'verified_fix', report.outcome.reasons.join('\n'));
  assert.match(report.fix!.diff, /\+  if \(code == null\) return null;/);
  assert.doesNotMatch(report.fix!.diff, /No newline at end of file/);
});

test('when every fix reply is unusable (truncated, no blocks, bad edits) the report says so instead of blaming paths', async () => {
  const c = makeRepo({ rename: false });
  const { report } = await run(c, { 'write fix': (k) => (k % 2 ? 'Here is the fix:\nFILE: src/discounts.js\n```js\nexport function normalize(code) {' : 'EDIT: src/discounts.js\n<<<<<<< SEARCH\nnot in the file\n=======\nx\n>>>>>>> REPLACE\n') });
  const why = report.outcome.reasons.at(-1)!;
  assert.equal(report.outcome.status, 'cause_confirmed');
  assert.match(why, /no candidate fix was tested/i);
  assert.match(why, /unusable/);
  assert.doesNotMatch(why, /may not touch/);
});

test('a live run titles every card by its check, keeps the model wording as proposals, and confirms only the commit', async () => {
  const c = makeRepo({ inputs: true });
  const hyps = JSON.stringify({ hypotheses: [
    { kind: 'code_change', title: 'normalize crashes on null', rationale: 'stack', suspectSha: c.bug.slice(0, 7) },
    { kind: 'traffic_or_data', title: 'Subset of orders carry null discount codes', rationale: 'mobile' },
    { kind: 'config_change', title: 'Env override sets the discount mode', rationale: 'guess' },
    { kind: 'infrastructure', title: 'Payment provider outage', rationale: 'guess' },
    { kind: 'infrastructure', title: 'Network egress failure', rationale: 'guess' },
  ] });
  const { report } = await run(c, { 'propose hypotheses': hyps, 'write fix': fix({ 'src/discounts.js': FIXED }) });
  const byKind = (k: string) => report.hypotheses.filter((h) => h.kind === k);
  assert.equal(byKind('infrastructure').length, 1, 'one card per check');
  assert.deepEqual(byKind('infrastructure')[0].proposals, ['Payment provider outage', 'Network egress failure']);
  assert.equal(byKind('traffic_or_data')[0].title, CLAIM.traffic_or_data);
  assert.ok(byKind('traffic_or_data')[0].proposals?.includes('Subset of orders carry null discount codes'));
  const input = byKind('input_data')[0];
  assert.equal(input.status, 'supported');
  for (const h of report.hypotheses) if (h.status === 'confirmed') assert.equal(h.kind, 'code_change');
  assert.equal(report.hypotheses.find((h) => h.status === 'confirmed')!.suspectSha, c.bug);
  assert.match(report.ciGap!.summary, /The existing suite passed on the failing deploy/);
});

test('a regression that shipped one deploy earlier is still found and proven', async () => {
  const c = makeEarlierRepo();
  const { report } = await run(c as any, { 'write fix': fix({ 'src/discounts.js': FIXED }) });
  assert.equal(report.outcome.confirmedSha, c.bug, report.outcome.reasons.join('\n'));
  assert.ok(report.timeline.some((t) => /already had these errors|walked back/i.test(t.title)) || report.outcome.reasons.some((r) => /already had these errors/.test(r)));
});
});
