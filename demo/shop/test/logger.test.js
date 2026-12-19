import test from 'node:test';
import assert from 'node:assert/strict';
import { inputShape } from '../src/logger.js';

test('input shape records field types, never values', () => {
  assert.deepEqual(inputShape({ items: [{ sku: 'MUG' }], region: 'US-CA', discountCode: null, note: 'gift' }), { items: 'array', region: 'string', discountCode: 'null', note: 'string' });
  assert.equal(inputShape(null), undefined);
  assert.equal(inputShape([1]), undefined);
});
