import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkout } from '../src/checkout.js';

const fakeCharge = async ({ amountCents, currency, orderId }) => ({ chargeId: `ch_${orderId}`, amountCents, currency, status: 'succeeded' });

test('checkout charges the quoted total', async () => {
  const order = await checkout({ items: [{ sku: 'CAP-FLARE', qty: 1 }], region: 'US-NY' }, { chargeFn: fakeCharge });
  assert.equal(order.payment.status, 'succeeded');
  assert.equal(order.payment.amountCents, order.totalCents);
});

test('checkout rejects unknown SKUs before charging', async () => {
  let charged = false;
  await assert.rejects(
    checkout({ items: [{ sku: 'NOPE', qty: 1 }], region: 'US-NY' }, { chargeFn: async () => { charged = true; } }),
    /Unknown SKU/,
  );
  assert.equal(charged, false);
});
