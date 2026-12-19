import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CLAIM, restateEvents, restateHypotheses } from './claims.js';
import type { Hypothesis, TimelineItem } from './types.js';

// Saved hypotheses from three live runs whose card titles did not match what was checked (brief 3, A1).
const cases = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/a1-cases.json'), 'utf8')) as Record<string, { hypotheses: Hypothesis[]; timeline: TimelineItem[] }>;
const restated = (id: string) => restateHypotheses(cases[id].hypotheses, cases[id].timeline);
const deterministic = new Set<string>(Object.values(CLAIM).flatMap((v) => (typeof v === 'string' ? [v] : [])));
const isClaim = (h: Hypothesis) => h.kind === 'code_change' ? /^[0-9a-f]{7} ".*" caused this error$/.test(h.title) : deterministic.has(h.title);

for (const id of Object.keys(cases)) {
  test(`${id}: every card title states what its check tested; the model's wording is kept as an unjudged proposal`, () => {
    const before = cases[id].hypotheses;
    const after = restated(id);
    for (const h of after) assert.ok(isClaim(h), `not a deterministic claim: ${h.title}`);
    for (const b of before.filter((x) => !/^(Baseline|Shipped in the failing deploy)/.test(x.rationale))) assert.ok(after.some((h) => h.proposals?.includes(b.title) || h.title === b.title), `lost the model's wording: ${b.title}`);
  });
}

test('alert_mxue7lcu: "Payment provider outage" is no longer shown as ruled out while the verdict favours an outage', () => {
  const after = restated('alert_mxue7lcu');
  for (const h of after.filter((x) => x.status === 'eliminated')) assert.doesNotMatch(h.title, /outage/i);
  const infra = after.find((h) => h.kind === 'infrastructure')!;
  assert.equal(infra.status, 'supported');
  assert.equal(infra.title, CLAIM.infrastructure);
});

test('alert_mxudh0cy: the null-discount-code observation is not ruled out by a request-rate check', () => {
  const after = restated('alert_mxudh0cy');
  const traffic = after.find((h) => h.kind === 'traffic_or_data')!;
  assert.equal(traffic.title, CLAIM.traffic_or_data);
  assert.ok(traffic.proposals?.some((p) => /null discount/.test(p)));
  for (const h of after.filter((x) => x.status === 'eliminated')) assert.doesNotMatch(h.title, /null discount/i);
});

test('alert_mxudfy25: the config card is not confirmed because the commit touches a config file; no override was shown', () => {
  const cfg = restated('alert_mxudfy25').find((h) => h.kind === 'config_change')!;
  assert.notEqual(cfg.status, 'confirmed');
  assert.equal(cfg.title, CLAIM.config_change);
  assert.doesNotMatch(cfg.title, /override/);
});

test('only a commit can be confirmed', () => {
  for (const id of Object.keys(cases)) for (const h of restated(id)) if (h.status === 'confirmed') assert.equal(h.kind, 'code_change');
});

test('restating events: the hypotheses list and later per-card updates agree, merged cards are not shown twice', () => {
  const { hypotheses, timeline } = cases.alert_mxue7lcu;
  const dup: Hypothesis = { ...hypotheses.find((h) => h.kind === 'infrastructure')!, id: 'hX', title: 'Second infra idea', rationale: 'model' };
  const events: any[] = [
    { type: 'timeline', items: timeline },
    { type: 'hypotheses', items: [...hypotheses, dup] },
    ...hypotheses.map((h) => ({ type: 'hypothesis', item: h })),
    { type: 'hypothesis', item: dup },
  ];
  const out = restateEvents(events);
  const list = out.find((e) => e.type === 'hypotheses').items as Hypothesis[];
  assert.equal(list.filter((h) => h.kind === 'infrastructure').length, 1);
  const updates = out.filter((e) => e.type === 'hypothesis').map((e) => e.item as Hypothesis);
  assert.ok(!updates.some((h) => h.id === 'hX'));
  const infra = updates.find((h) => h.kind === 'infrastructure')!;
  assert.equal(infra.title, CLAIM.infrastructure);
  assert.ok(infra.proposals!.includes('Second infra idea'));
  assert.deepEqual(restateEvents(out), out, 'idempotent');
});
