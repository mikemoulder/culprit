import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHypothesis, gather } from './investigate.js';
import { makeRepo } from './testkit.js';
import type { Hypothesis, HypothesisKind } from './types.js';

const hyp = (kind: HypothesisKind, suspectSha?: string): Hypothesis => ({ id: 'h', kind, title: kind, rationale: '', suspectSha, status: 'open', evidence: [] });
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
