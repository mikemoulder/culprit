import test from 'node:test';
import assert from 'node:assert/strict';
import { finalLine, modelsLine, plural } from './terminal.js';
import { noSingleValue } from './investigate.js';
import { importChain, importReach } from './codepath.js';
import type { LlmCall, LogEvent, Report } from './types.js';

test('plural: one commit, two commits, zero groups', () => {
  assert.equal(plural(1, 'commit'), '1 commit');
  assert.equal(plural(3, 'commit'), '3 commits');
  assert.equal(plural(0, 'group'), '0 groups');
  assert.equal(plural(1, 'suspect commit'), '1 suspect commit');
});

const call = (servedModel: string, ms: number, extra: Partial<LlmCall> = {}): LlmCall =>
  ({ purpose: 'p', requestedModel: 'auto', servedModel, ms, traceId: 'trace-secret-123', promptTokens: 10, ...extra });

test('models line: served models with counts, most used first, model time summed; nothing else from a call', () => {
  const line = modelsLine([call('glm-5p3', 4500), call('deepseek-v4p1-flash-1214-ultrafast', 1400), call('deepseek-v4p1-flash-1214-ultrafast', 1200), call('deepseek-v4p1-flash-1214-ultrafast', 800)], 15700);
  assert.equal(line, 'Nexus Auto served: deepseek-v4p1-flash-1214-ultrafast ×3, glm-5p3 ×1 (4 calls, 7.9 s of model time summed, in a 15.7 s run)');
  assert.doesNotMatch(line!, /trace|fw_|Bearer|x-firerouter/i);
  assert.equal(modelsLine([], 1000), null);
  assert.match(modelsLine([call('m', 1000, { requestedModel: 'some/other' })], 2000)!, /^Models served: m ×1 \(1 call,/);
});

const report = (outcome: Partial<Report['outcome']>, extra: Partial<Report> = {}) =>
  ({ durationMs: 18_400, suspectAuthor: 'Ana Lima', outcome: { status: 'verified_fix', ...outcome }, ...extra }) as unknown as Report;

test('final line: outcome, commit and author, time', () => {
  assert.equal(finalLine(report({ status: 'verified_fix', confirmedSha: '679cc82c5aaf' })), 'FIX VERIFIED · 679cc82 by Ana Lima · 18.4 s');
  assert.equal(finalLine(report({ status: 'cause_confirmed', confirmedSha: 'e4b2ca0aaaa' })), 'CAUSE CONFIRMED · e4b2ca0 by Ana Lima · 18.4 s');
  assert.equal(finalLine(report({ status: 'correlated', suspectedSha: '9eac413bbb' })), 'LIKELY CAUSE, NOT PROVEN · 9eac413 suspected, not proven · 18.4 s');
  assert.equal(finalLine(report({ status: 'inconclusive' }, { durationMs: 4_900, suspectAuthor: undefined })), 'INCONCLUSIVE · no commit confirmed · 4.9 s');
});

const req = (input: Record<string, string>, ok: boolean): LogEvent => ({ ts: '2026-12-20T10:00:00Z', input, status: ok ? 200 : 500 } as unknown as LogEvent);

test('input check sentence: says only single values were judged, and names a separating set as a pattern', () => {
  const failing = ['GB', 'AU', 'JP', 'GB', 'AU', 'JP'].map((country) => req({ country, items: 'array' }, false));
  const ok = ['US', 'DE', 'US', 'FR', 'CA', 'US', 'NL', 'US'].map((country) => req({ country, items: 'array' }, true));
  assert.equal(noSingleValue(failing, ok),
    'No single value of a logged input field (country, items) separates the 6 failing requests from the 8 succeeding ones; together the values AU, GB, JP of country do (6 of 6 failing, 0 of 8 succeeding), but only single values are judged');
});

test('input check sentence: no set is claimed when none separates, or when the set would be large', () => {
  const failing = ['US', 'DE', 'US'].map((country) => req({ country }, false));
  const ok = ['US', 'DE', 'FR', 'US'].map((country) => req({ country }, true));
  assert.equal(noSingleValue(failing, ok), 'No single value of a logged input field (country) separates the 3 failing requests from the 4 succeeding ones');
  const many = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((country) => req({ country }, false));
  const rest = ['B1', 'B2', 'B3'].map((country) => req({ country }, true));
  assert.doesNotMatch(noSingleValue(many, rest), /together/);
});

test('import chain: the path the graph followed, stack file first', () => {
  const files: Record<string, string> = { 'src/orders.js': "import { p } from './pricing.js';\nimport { s } from './shipping.js';", 'src/pricing.js': "import { c } from './catalog.js';", 'src/shipping.js': '', 'src/catalog.js': '' };
  const r = importReach((p) => files[p] ?? null, Object.keys(files), ['src/shipping.js', 'src/orders.js'], []);
  assert.deepEqual(importChain(r, 'src/catalog.js'), ['src/orders.js', 'src/pricing.js', 'src/catalog.js']);
  assert.deepEqual(importChain(r, 'src/orders.js'), ['src/orders.js']);
});
