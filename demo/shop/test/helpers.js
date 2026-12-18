import assert from 'node:assert/strict';

// Money assertions tolerate a one-cent difference to absorb rounding order.
export function assertCents(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) <= 1, `${message ?? 'cents'}: expected ~${expected}, got ${actual}`);
}
