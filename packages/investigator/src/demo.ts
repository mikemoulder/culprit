// `culprit demo`: a small made-up shop in a temp folder, with a bug planted in its last deploy,
// logs of the traffic it served and its deploy records. The investigation that follows is real:
// real model calls and real test runs on these commits.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseInput } from './inputs.js';

const CART = `import { applyCoupon } from './coupons.js';

export function lineTotal(item) {
  return item.price * item.qty;
}

export function cartTotal(items, coupon) {
  const subtotal = items.reduce((sum, item) => sum + lineTotal(item), 0);
  return applyCoupon(subtotal, coupon);
}
`;
const COUPONS_OK = `const RATES = { SAVE10: 0.1, HALF: 0.5 };

export function applyCoupon(total, code) {
  if (!code) return total;
  const rate = RATES[code] ?? 0;
  return Math.round(total * (1 - rate));
}
`;
const COUPONS_BAD = `const RATES = { SAVE10: 0.1, HALF: 0.5 };

// Mobile clients send codes in any case and with spaces.
export function applyCoupon(total, code) {
  const rate = RATES[code.trim().toUpperCase()] ?? 0;
  return Math.round(total * (1 - rate));
}
`;
const TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { cartTotal } from '../src/cart.js';

const items = [{ price: 1200, qty: 2 }, { price: 450, qty: 1 }];

test('total without a coupon', () => assert.equal(cartTotal(items, ''), 2850));
test('SAVE10 takes 10% off', () => assert.equal(cartTotal(items, 'SAVE10'), 2565));
test('unknown codes are ignored', () => assert.equal(cartTotal(items, 'NOPE'), 2850));
`;

export interface Demo { dir: string; input: CaseInput }

/** Build the demo repository and its evidence. Nothing outside `dir` is written. */
export function buildDemo(now = new Date()): Demo {
  const dir = mkdtempSync(join(tmpdir(), 'culprit-demo-'));
  const repo = join(dir, 'shop');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
  const commit = (message: string, author: [string, string], minutesAgo: number) => {
    git(['add', '-A']);
    const when = at(minutesAgo);
    git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: author[0], GIT_COMMITTER_EMAIL: author[1], GIT_COMMITTER_DATE: when });
    return git(['rev-parse', 'HEAD']);
  };
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo-shop', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  writeFileSync(join(repo, 'src/cart.js'), CART);
  writeFileSync(join(repo, 'src/coupons.js'), COUPONS_OK);
  writeFileSync(join(repo, 'test/cart.test.js'), TEST);
  const healthy = commit('cart: totals and coupons', ['Avery Chen', 'avery@example.com'], 180);
  writeFileSync(join(repo, 'README.md'), '# Demo shop\n\nA made-up service for `culprit demo`.\n');
  commit('docs: add a README', ['Jordan Blake', 'jordan@example.com'], 50);
  writeFileSync(join(repo, 'src/coupons.js'), COUPONS_BAD);
  const bad = commit('coupons: accept codes in any case from the mobile app', ['Sam Rivera', 'sam@example.com'], 45);

  // The stack trace production would log: run the deployed code once with a missing coupon.
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', "import { cartTotal } from './src/cart.js'; try { cartTotal([{ price: 1200, qty: 1 }], null); } catch (e) { console.log(e.stack); }"], { cwd: repo, encoding: 'utf8' });
  // Keep the error line and the app frames; the probe's own eval and loader frames are not the service's.
  const stack = probe.stdout.trim().split(repo).join('/srv/shop').split('\n').filter((l, i) => i === 0 || l.includes('/srv/shop/src/')).join('\n');

  const deploys = [{ ts: at(120), sha: healthy }, { ts: at(30), sha: bad }];
  const logs: object[] = [];
  const short = (s: string) => s.slice(0, 7);
  let n = 0;
  const request = (minutesAgo: number, release: string, coupon: string | null) => {
    const id = (++n).toString(16).padStart(6, '0');
    const crash = release === short(bad) && coupon === null;
    logs.push({
      ts: at(minutesAgo), level: crash ? 'error' : 'info', event: 'request', release, requestId: id, route: 'POST /checkout',
      status: crash ? 500 : 201, ms: crash ? 3 : 12, input: { items: 'array', coupon: coupon === null ? 'null' : 'string' },
      ...(crash ? { error: { name: 'TypeError', message: "Cannot read properties of null (reading 'trim')", stack } } : {}),
    });
  };
  const coupons = [null, 'SAVE10', null, 'save10 ', null, 'HALF'];
  for (let i = 0; i < 48; i++) request(118 - i * 1.8, short(healthy), coupons[i % coupons.length]);
  for (let i = 0; i < 48; i++) request(29 - i * 0.5, short(bad), coupons[i % coupons.length]);
  writeFileSync(join(dir, 'app.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(dir, 'deploys.jsonl'), deploys.map((d) => JSON.stringify(d)).join('\n') + '\n');
  return { dir, input: { repo, logs: join(dir, 'app.jsonl'), deploys: join(dir, 'deploys.jsonl'), title: 'Checkout failing after the coupon change', test: ['npm', 'test'], at: now.toISOString() } };
}
