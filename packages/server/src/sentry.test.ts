import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sentryToAlert, verifySentrySignature } from './sentry.js';
import { parseAlert, type Registry } from './intake.js';

// Built from Sentry's documented example payload, not captured from Sentry: see fixtures/README.md.
const raw = readFileSync(join(import.meta.dirname, 'fixtures/sentry-issue-alert.json'));
const secret = 'test-client-secret';
const sign = (body: Buffer | string, key = secret) => createHmac('sha256', key).update(body).digest('hex');
const reg: Registry = new Map([['ember-goods', { repo: '/r', logs: { file: '/l' }, deploys: { file: '/d' }, sentryProjects: ['ember-goods'] }]]);

test('signature: HMAC-SHA256 hex of the raw body with the client secret is accepted', () => {
  assert.equal(verifySentrySignature(raw, sign(raw), secret), true);
});

test('signature: a changed body, another secret, a missing or malformed header are refused', () => {
  const tampered = Buffer.from(raw.toString().replace('a36245b', 'deadbee'));
  assert.equal(verifySentrySignature(tampered, sign(raw), secret), false);
  assert.equal(verifySentrySignature(raw, sign(raw, 'other'), secret), false);
  assert.equal(verifySentrySignature(raw, undefined, secret), false);
  assert.equal(verifySentrySignature(raw, 'abc', secret), false);
  assert.equal(verifySentrySignature(raw, sign(raw), ''), false);
});

test('signature is checked over the bytes received, not re-serialized JSON', () => {
  const reformatted = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
  assert.notEqual(reformatted.length, raw.length);
  assert.equal(verifySentrySignature(reformatted, sign(raw), secret), false);
});

test('an issue alert becomes an alert for the service mapped to its project slug, carrying the error signature, release and route', () => {
  const r = sentryToAlert('event_alert', JSON.parse(raw.toString()), reg);
  assert.ok(r.kind === 'alert', JSON.stringify(r));
  assert.equal(r.body.service, 'ember-goods');
  assert.equal(r.body.id, 'sentry_9f2c41d0b7a84e1e8c6d2f35a1b0c7e4');
  assert.equal(r.body.release, 'a36245b');
  assert.equal(r.body.ts, '2026-12-19T12:00:50.000Z');
  assert.deepEqual(r.body.signature, { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')" });
  assert.equal(r.body.signal.route, 'POST /checkout');
  assert.match(r.body.title, /Checkout errors/);
});

test('other resources are acknowledged and ignored; unknown projects and malformed events are refused', () => {
  assert.equal(sentryToAlert('installation', {}, reg).kind, 'ignored');
  const p = JSON.parse(raw.toString());
  p.data.event.url = 'https://sentry.io/api/0/projects/test-org/billing/events/1/';
  const u = sentryToAlert('event_alert', p, reg);
  assert.ok(u.kind === 'error' && /project "billing"/.test(u.error));
  assert.equal(sentryToAlert('event_alert', { data: {} }, reg).kind, 'error');
});

test('an event without a release is passed on as "unknown", so the investigation flags it rather than guessing', () => {
  const p = JSON.parse(raw.toString());
  p.data.event.release = null;
  p.data.event.tags = p.data.event.tags.filter((t: string[]) => t[0] !== 'release');
  const r = sentryToAlert('event_alert', p, reg);
  assert.ok(r.kind === 'alert');
  assert.equal(r.body.release, 'unknown');
});

test('the mapped alert passes the same intake validation as any other alert', () => {
  const r = sentryToAlert('event_alert', JSON.parse(raw.toString()), reg);
  assert.ok(r.kind === 'alert');
  const parsed = parseAlert(r.body, reg);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.equal(parsed.alert.repo, '/r');
});
