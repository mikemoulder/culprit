import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stackFunctions, whyCiMissed } from './ci.js';

// The demo shop's real test files, as the rounding incident saw them.
const shop = join(import.meta.dirname, '../../../demo/shop');
const tests = readdirSync(join(shop, 'test')).map((f) => `test/${f}`);
const read = (p: string) => { try { return readFileSync(join(shop, p), 'utf8'); } catch { return null; } };
const stack = 'PaymentError: Gateway rejected charge\n    at charge (/srv/shop/src/payments.js:13:11)\n    at async checkout (/srv/shop/src/checkout.js:8:19)';

test('rounding: the closest test is the pricing test; it allowed a one-cent tolerance, and the gateway was stubbed', () => {
  const gap = whyCiMissed(read, tests, ['src/pricing.js'], ['src/payments.js', 'src/checkout.js'], stackFunctions(stack), { passed: true, tests: 16 });
  assert.equal(gap.closest?.path, 'test/pricing.test.js');
  const tol = gap.allowances.find((a) => a.kind === 'tolerance')!;
  assert.equal(tol.file, 'test/helpers.js');
  assert.match(tol.code, /Math\.abs\(actual - expected\) <= 1/);
  const stub = gap.allowances.find((a) => a.kind === 'stub')!;
  assert.equal(stub.file, 'test/checkout.test.js');
  assert.match(stub.code, /fakeCharge/);
  assert.match(stub.note, /charge/);
  assert.match(gap.summary, /passed on the failing deploy \(16 tests\)/);
});

test('only what the test code supports: no tolerance or stub is claimed when none exists', () => {
  const files: Record<string, string> = { 'test/a.test.js': "import { f } from '../src/a.js';\ntest('x', () => assert.equal(f(1), 2));\n" };
  const gap = whyCiMissed((p) => files[p] ?? null, Object.keys(files), ['src/a.js'], ['src/a.js'], ['f'], undefined);
  assert.equal(gap.closest?.path, 'test/a.test.js');
  assert.deepEqual(gap.allowances, []);
  const none = whyCiMissed((p) => files[p] ?? null, Object.keys(files), ['src/b.js'], ['src/b.js'], [], undefined);
  assert.equal(none.closest, undefined);
  assert.match(none.summary, /No existing test imports src\/b\.js/);
});

test('stack function names come from the frames, without wrappers', () => {
  assert.deepEqual(stackFunctions(stack), ['charge', 'checkout']);
  assert.deepEqual(stackFunctions('TypeError: x\n    at Object.<anonymous> (/a.js:1:1)\n    at Module.normalize (/b.js:2:2)'), ['normalize']);
});
