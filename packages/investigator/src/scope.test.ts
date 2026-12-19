import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHypothesis, gather } from './investigate.js';
import { makeEarlierRepo, makeRepo } from './testkit.js';
import { CLAIM } from './claims.js';
import type { Hypothesis, HypothesisKind } from './types.js';

const hyp = (kind: HypothesisKind, suspectSha?: string): Hypothesis => ({ id: 'h', kind, title: 'model wording', rationale: '', suspectSha, status: 'open', evidence: [] });
const checked = (c: ReturnType<typeof makeRepo>, kind: HypothesisKind, sha?: string) => {
  const ctx = gather(c.alert);
  const h = hyp(kind, sha);
  checkHypothesis(h, ctx, ctx.signatures[0]);
  return h;
};

test('a louder, unrelated error on another route does not take over the case', () => {
  const ctx = gather(makeRepo({ noise: true }).alert);
  assert.equal(ctx.signatures[0].name, 'TypeError');
  assert.ok(ctx.signatures.every((s) => s.name !== 'RangeError'));
});

test('an alert release with no deploy record is flagged, not silently replaced', () => {
  const ctx = gather(makeRepo({ release: 'deadbee' }).alert);
  assert.match(ctx.releaseNote ?? '', /"deadbee" has no deploy record/);
});

test('missing baseline traffic is unknown, not support for the traffic hypothesis', () => {
  const h = checked(makeRepo({ noBaseline: true }), 'traffic_or_data');
  assert.equal(h.status, 'unknown');
  assert.ok(h.evidence.every((e) => e.unknown));
});

test('infrastructure: failing upstream calls support it; an app TypeError with no upstream signal rules it out', () => {
  const outage = checked(makeRepo({ outage: true }), 'infrastructure');
  assert.equal(outage.status, 'supported');
  assert.match(outage.evidence.map((e) => e.summary).join('\n'), /payments.*503/);
  assert.equal(checked(makeRepo(), 'infrastructure').status, 'eliminated');
});

test('a commit is ruled out when the same error was already happening on the previous release', () => {
  const c = makeRepo({ outage: true });
  const h = checked(c, 'code_change', c.bug);
  assert.equal(h.status, 'eliminated');
  assert.match(h.evidence.filter((e) => !e.supports).map((e) => e.summary).join('\n'), /previous release/);
});

test('input data: failing requests that share a value the succeeding ones lack support a contributing condition', () => {
  const h = checked(makeRepo({ inputs: true }), 'input_data');
  assert.equal(h.status, 'supported');
  assert.equal(h.title, CLAIM.input_data);
  assert.match(h.evidence[0].summary, /All 5 failing requests had discountCode = null; 0 of 5 succeeding requests did/);
});

test('input data: without request input in the logs the claim is unknown, not ruled out', () => {
  const h = checked(makeRepo(), 'input_data');
  assert.equal(h.status, 'unknown');
  assert.match(h.evidence[0].summary, /no request input/);
});

test('every checked card carries the claim its check tested as its title', () => {
  const c = makeRepo({ inputs: true });
  for (const kind of ['config_change', 'dependency_change', 'traffic_or_data', 'infrastructure', 'input_data'] as const) assert.equal(checked(c, kind).title, CLAIM[kind]);
  assert.equal(checked(c, 'code_change', c.bug).title, CLAIM.code(c.bug, 'discounts: normalize codes from mobile clients'));
});

test('the evidence window ends at evidenceUntil, not at the event time: a log line written just after the event still counts', () => {
  const c = makeRepo();
  const lastError = gather(c.alert).signatures[0].lastSeen;
  const early = { ...c.alert, ts: new Date(Date.parse(lastError) - 1).toISOString() };
  assert.ok(gather(early).signatures[0].count < gather(c.alert).signatures[0].count, 'without a separate window end the last error is lost');
  const fixed = gather({ ...early, evidenceUntil: new Date(Date.parse(lastError) + 1000).toISOString() });
  assert.equal(fixed.signatures[0].count, gather(c.alert).signatures[0].count);
});

test('a regression from one deploy earlier: the range walks back to the last release with traffic and none of these errors', () => {
  const c = makeEarlierRepo();
  const ctx = gather(c.alert);
  assert.equal(ctx.lastGood?.sha, c.healthy);
  assert.deepEqual(ctx.candidates.map((x) => x.sha), [c.bug, c.deploy]);
  assert.match(ctx.rangeNote ?? '', /already had these errors/);
  const h = hyp('code_change', c.bug);
  checkHypothesis(h, ctx, ctx.signatures[0]);
  assert.notEqual(h.status, 'eliminated', h.evidence.map((e) => e.summary).join('\n'));
});

test('a release with no traffic is skipped and never called healthy', () => {
  const c = makeEarlierRepo({ quietRelease: true });
  const ctx = gather(c.alert);
  assert.equal(ctx.lastGood?.sha, c.healthy);
  assert.match(ctx.rangeNote ?? '', new RegExp(`${c.quiet!.slice(0, 7)} had no traffic`));
});

test('the previous release is not walked past when a failing dependency explains its errors', () => {
  const ctx = gather(makeRepo({ outage: true }).alert);
  assert.equal(ctx.rangeNote, undefined);
  assert.equal(ctx.candidates.length, 1);
});
