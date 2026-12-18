import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hedged } from './llm.js';

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); });
});

test('fast first attempt wins and no hedge starts', async () => {
  const lanes: number[] = [];
  const v = await hedged(async (_s, lane) => { lanes.push(lane); await sleep(10); return `lane${lane}`; }, 50);
  assert.equal(v, 'lane1');
  await sleep(80);
  assert.deepEqual(lanes, [1]);
});

test('slow first attempt: hedge wins and the first is aborted', async () => {
  let aborted = false;
  const v = await hedged(async (signal, lane) => {
    if (lane === 1) { signal.addEventListener('abort', () => (aborted = true)); await sleep(500, signal); return 'lane1'; }
    await sleep(10); return 'lane2';
  }, 30);
  assert.equal(v, 'lane2');
  assert.equal(aborted, true);
});

test('first attempt unusable early: hedge starts immediately', async () => {
  const started: number[] = [];
  const t0 = Date.now();
  const v = await hedged(async (_s, lane) => { started.push(Date.now() - t0); return lane === 1 ? null : 'lane2'; }, 1000);
  assert.equal(v, 'lane2');
  assert.ok(started[1] < 100, `hedge started after ${started[1]}ms`);
});

test('both unusable resolves null', async () => {
  assert.equal(await hedged(async () => null, 10), null);
});

test('an error in one lane does not beat a usable result in the other', async () => {
  const v = await hedged(async (_s, lane) => { if (lane === 1) throw new Error('network'); await sleep(5); return 'ok'; }, 1000);
  assert.equal(v, 'ok');
});

test('errors in both lanes reject', async () => {
  await assert.rejects(hedged(async () => { throw new Error('down'); }, 5), /down/);
});
