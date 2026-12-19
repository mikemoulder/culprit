import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { loadRegistry, parseAlert, readBodyCapped, requestGuard, BodyTooLarge } from './intake.js';

const dir = mkdtempSync(join(tmpdir(), 'culprit-reg-'));
mkdirSync(join(dir, 'shop')); execFileSync('git', ['init', '-q'], { cwd: join(dir, 'shop') });
writeFileSync(join(dir, 'logs.jsonl'), ''); writeFileSync(join(dir, 'deploys.jsonl'), '');
const cfg = join(dir, 'services.json');
writeFileSync(cfg, JSON.stringify({ services: { shop: { repo: 'shop', logs: { file: 'logs.jsonl' }, deploys: { file: 'deploys.jsonl' }, testCommand: ['npm', 'test', '--silent'] } } }));
const reg = loadRegistry(cfg);
const ok = { id: 'alert_1', ts: '2026-12-19T12:00:00.000Z', service: 'shop', title: 'Checkout errors', release: 'abc1234', signal: { route: 'POST /checkout', errorRate: 0.4, window: '60s', threshold: 0.05 } };

test('a registered service supplies repo, log, deploy source and test command from server config, resolved next to the config file', () => {
  const r = parseAlert(ok, reg);
  assert.ok(r.ok);
  assert.equal(r.alert.repo, join(dir, 'shop'));
  assert.equal(r.alert.logFile, join(dir, 'logs.jsonl'));
  assert.equal(r.alert.deploysFile, join(dir, 'deploys.jsonl'));
  assert.deepEqual(r.alert.testCommand, ['npm', 'test', '--silent']);
});

test('caller-supplied paths are refused, not used', () => {
  for (const k of ['repo', 'logFile', 'deploysFile', 'testCommand']) {
    const r = parseAlert({ ...ok, [k]: '/etc' }, reg);
    assert.equal(r.ok, false, k);
    assert.match(!r.ok ? r.error : '', new RegExp(k));
  }
});

test('payload validation: unknown service, bad id, bad timestamp, overlong title, wrong types', () => {
  const bad: [unknown, RegExp][] = [
    [{ ...ok, service: 'nope' }, /unknown service "nope"/],
    [{ ...ok, id: '../x' }, /id/],
    [{ ...ok, ts: 'yesterday' }, /ts/],
    [{ ...ok, title: 'x'.repeat(301) }, /title/],
    [{ ...ok, release: 5 }, /release/],
    [{ ...ok, signal: { route: 7 } }, /signal\.route/],
    [[], /object/],
    [null, /object/],
  ];
  for (const [body, re] of bad) { const r = parseAlert(body, reg); assert.equal(r.ok, false); assert.match(!r.ok ? r.error : '', re); }
});

test('a registry entry whose repo is not a git repository is rejected at load time', () => {
  const c2 = join(dir, 'bad.json');
  writeFileSync(c2, JSON.stringify({ services: { x: { repo: 'logs.jsonl', logs: { file: 'logs.jsonl' }, deploys: { file: 'deploys.jsonl' } } } }));
  assert.throws(() => loadRegistry(c2), /x: repo .* is not a git repository/);
});

test('the request body is capped', async () => {
  const big = Readable.from([Buffer.alloc(70_000, 'a')]);
  await assert.rejects(readBodyCapped(big as any, 65_536), BodyTooLarge);
  assert.deepEqual(await readBodyCapped(Readable.from([Buffer.from('{"a":1}')]) as any, 65_536), Buffer.from('{"a":1}'));
});

test('the evidence window runs to when the alert was received, never before its event time', () => {
  const now = new Date('2026-12-19T12:00:03.000Z');
  const r = parseAlert(ok, reg, now);
  assert.ok(r.ok);
  assert.equal(r.alert.ts, '2026-12-19T12:00:00.000Z');
  assert.equal(r.alert.evidenceUntil, '2026-12-19T12:00:03.000Z');
  const late = parseAlert(ok, reg, new Date('2026-12-19T11:00:00.000Z'));
  assert.ok(late.ok && late.alert.evidenceUntil === late.alert.ts);
  assert.equal(parseAlert({ ...ok, evidenceUntil: '2030-01-01T00:00:00Z' }, reg).ok, false, 'callers cannot set it');
});

test('requests must name a loopback host unless configured, which stops DNS rebinding', () => {
  assert.equal(requestGuard('GET', { host: '127.0.0.1:4300' }), null);
  assert.equal(requestGuard('GET', { host: 'localhost:4300' }), null);
  assert.match(requestGuard('GET', { host: 'evil.example:4300' }) ?? '', /host/);
  assert.equal(requestGuard('GET', { host: 'culprit.internal:4300' }, { hosts: ['culprit.internal'] }), null);
});

test('state-changing requests from another site are refused; servers and the board itself are not', () => {
  assert.equal(requestGuard('POST', { host: '127.0.0.1:4300' }), null, 'webhooks send no Origin');
  assert.equal(requestGuard('POST', { host: '127.0.0.1:4300', origin: 'http://127.0.0.1:4300' }), null);
  assert.equal(requestGuard('POST', { host: 'localhost:4300', origin: 'http://localhost:5173' }), null, 'board dev server');
  assert.match(requestGuard('POST', { host: '127.0.0.1:4300', origin: 'https://evil.example' }) ?? '', /another site/);
  assert.match(requestGuard('POST', { host: '127.0.0.1:4300', origin: 'null' }) ?? '', /another site/);
  assert.match(requestGuard('POST', { host: '127.0.0.1:4300', 'sec-fetch-site': 'cross-site' }) ?? '', /another site/);
  assert.equal(requestGuard('GET', { host: '127.0.0.1:4300', origin: 'https://evil.example' }), null, 'reads are governed by CORS, which the server does not grant');
});
