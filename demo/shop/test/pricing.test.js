import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, taxRate } from '../src/pricing.js';
import { assertCents } from './helpers.js';

test('subtotal sums line items', () => {
  const q = quote({ items: [{ sku: 'MUG-EMBER', qty: 2 }, { sku: 'STK-PACK', qty: 1 }], region: 'US-TX' });
  assertCents(q.subtotalCents, 1899 * 2 + 499, 'subtotal');
});

test('tax is applied after discounts', () => {
  const q = quote({ items: [{ sku: 'HOOD-BLAZE', qty: 1 }], discountCode: 'WELCOME10', region: 'US-CA' });
  assertCents(q.discountCents, 600, 'discount');
  assertCents(q.taxCents, Math.round((5995 - 600) * 0.0725), 'tax');
});

test('orders over the threshold ship free', () => {
  const q = quote({ items: [{ sku: 'HOOD-BLAZE', qty: 1 }], region: 'US-TX' });
  assert.equal(q.shippingCents, 0);
});

test('small orders pay flat shipping', () => {
  const q = quote({ items: [{ sku: 'STK-PACK', qty: 2 }], region: 'US-TX' });
  assert.equal(q.shippingCents, 599);
});

test('FREESHIP waives shipping on small orders', () => {
  const q = quote({ items: [{ sku: 'STK-PACK', qty: 1 }], discountCode: 'FREESHIP', region: 'UK' });
  assert.equal(q.shippingCents, 0);
});

test('fixed discount never exceeds subtotal', () => {
  const q = quote({ items: [{ sku: 'STK-PACK', qty: 1 }], discountCode: 'FIVEOFF', region: 'US-TX' });
  assertCents(q.discountCents, 499, 'discount');
});

test('total adds every component', () => {
  const q = quote({ items: [{ sku: 'TEE-SPARK', qty: 1 }], region: 'EU-DE' });
  assertCents(q.totalCents, q.subtotalCents - q.discountCents + q.taxCents + q.shippingCents, 'total');
});

test('unsupported region is rejected', () => {
  assert.throws(() => taxRate('MARS'), /don't ship/);
});

test('empty cart is rejected', () => {
  assert.throws(() => quote({ items: [], region: 'US-TX' }), /empty/);
});
