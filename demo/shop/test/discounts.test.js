import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupDiscount } from '../src/discounts.js';

test('codes are case-insensitive and trimmed', () => {
  assert.equal(lookupDiscount('  welcome10 ').code, 'WELCOME10');
});

test('no code means no discount', () => {
  assert.equal(lookupDiscount(undefined), null);
  assert.equal(lookupDiscount(''), null);
});

test('unknown codes are rejected', () => {
  assert.throws(() => lookupDiscount('NOPE'), /Unknown discount/);
});
