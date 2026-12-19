import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { notificationText, notifyPayload, sendNotification } from './notify.js';

const verified: any = {
  alertId: 'alert_x', suspectSubject: 'discounts: normalize codes', suspectAuthor: 'Lena Fischer', deploySha: 'a'.repeat(40),
  outcome: { status: 'verified_fix', confirmedSha: 'b'.repeat(40), headline: 'bbbbbbb caused it.', reasons: ['The repro test passes on the parent.'], fixReadiness: 'verified', causeConfidence: 'high' },
  durationMs: 11234,
};
const refusal: any = {
  alertId: 'alert_y', deploySha: 'c'.repeat(40),
  outcome: { status: 'inconclusive', headline: 'No cause confirmed.', reasons: ['No code change is supported.'], leading: { kind: 'infrastructure', title: 'A failing dependency explains the errors', evidence: ['112 of 248 calls to payments failed (HTTP 503)'] }, nextChecks: ['Check the status of payments.'], fixReadiness: 'not_attempted', causeConfidence: 'low' },
  durationMs: 4200,
};

test('the text states the outcome, the commit or the favoured explanation, and links to the case', () => {
  const v = notificationText({ title: 'Checkout errors', service: 'ember-goods' }, verified, 'http://127.0.0.1:4300/#/i/alert_x');
  assert.match(v, /Fix verified/); assert.match(v, /bbbbbbb/); assert.match(v, /Lena Fischer/); assert.match(v, /#\/i\/alert_x/);
  const r = notificationText({ title: 'Payments failing', service: 'ember-goods' }, refusal, 'http://127.0.0.1:4300/#/i/alert_y');
  assert.match(r, /Inconclusive/); assert.match(r, /No commit confirmed/); assert.match(r, /favours a failing dependency/i); assert.match(r, /Check the status of payments/);
  assert.doesNotMatch(r, /PR|patch/);
});

test('Slack and Discord payload shapes', () => {
  assert.deepEqual(Object.keys(notifyPayload('https://hooks.slack.com/services/T/B/x', 'hi')), ['text']);
  assert.deepEqual(notifyPayload('https://discord.com/api/webhooks/1/abc', 'hi'), { content: 'hi', allowed_mentions: { parse: [] } });
});

test('posts to a local receiver; refuses plain http off loopback; a failing receiver does not throw', async () => {
  const got: any[] = [];
  const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push({ ct: req.headers['content-type'], body: JSON.parse(b) }); res.writeHead(req.url === '/fail' ? 500 : 200).end('ok'); }); });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  assert.equal(await sendNotification(`${url}/hook`, { text: 'hello' }), null);
  assert.deepEqual(got[0], { ct: 'application/json', body: { text: 'hello' } });
  assert.match((await sendNotification(`${url}/fail`, { text: 'x' })) ?? '', /500/);
  assert.match((await sendNotification('http://example.com/hook', { text: 'x' })) ?? '', /https/);
  srv.close();
});

test('untrusted text cannot ping a Slack workspace or a Discord server', () => {
  const hostile = 'fix <!channel> & <@U123> <https://evil.example|click>';
  const slack = notifyPayload('https://hooks.slack.com/services/T/B/x', hostile) as { text: string };
  assert.doesNotMatch(slack.text, /[<>]/);
  assert.match(slack.text, /&lt;!channel&gt; &amp; &lt;@U123&gt;/);
  const discord = notifyPayload('https://discord.com/api/webhooks/1/abc', '@everyone ' + hostile) as any;
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
});
