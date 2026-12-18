import { test } from 'node:test';
import assert from 'node:assert/strict';
import { charge } from '../src/payments.js';

test('charges a valid amount', async () => {
  const res = await charge({ amountCents: 2599, currency: 'USD', orderId: 'ord_test' });
  assert.equal(res.status, 'succeeded');
});

test('rejects non-positive amounts', async () => {
  await assert.rejects(charge({ amountCents: 0, currency: 'USD', orderId: 'ord_test' }), /positive integer/);
});
