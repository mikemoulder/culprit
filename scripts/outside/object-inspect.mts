// Culprit on an outside project: object-inspect, a zero-dependency npm library.
//
// REAL: the repository and its history; the regression (431bab2 "[New] add special handling for the
// global object" compares against `global`, which throws ReferenceError where `global` is undefined,
// e.g. Cloudflare Workers / Vercel Edge), first released in v1.13.0 and fixed upstream in d4d0965
// (v1.13.2); the project's own test suite; every error in the logs below, produced by actually
// running the released code.
// STAGED: there is no production service. We pretend an edge function logs request objects with
// object-inspect, "deployed" v1.12.3 and then v1.13.0 at the tags' real dates. Each log line comes
// from running that release's index.js in an edge-like scope (edge-sim.cjs) inside bubblewrap.
// The route, request count and timings are invented.
//
// Usage: npx tsx scripts/outside/object-inspect.mts <workspace>
//   <workspace>/repo          a clone of github.com/inspect-js/object-inspect
//   <workspace>/node_modules  its test dependencies, installed with --ignore-scripts
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { investigate } from '../../packages/investigator/src/investigate.ts';
import type { Alert } from '../../packages/investigator/src/types.ts';

const ws = process.argv[2];
if (!ws) throw new Error('usage: object-inspect.mts <workspace>');
const repo = join(ws, 'repo');
const here = dirname(fileURLToPath(import.meta.url));
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const GOOD = 'v1.12.3', BAD = 'v1.13.0';
const sha = (t: string) => git('rev-parse', `${t}^{commit}`);
const date = (t: string) => new Date(git('log', '-1', '--format=%cI', t)).toISOString();

// Run a release the way an edge runtime would, sandboxed: no network, read-only filesystem.
function runRelease(tag: string, calls: number): { ok: boolean; error?: { name: string; message: string; stack: string } }[] {
  const head = git('rev-parse', 'HEAD');
  git('-c', 'advice.detachedHead=false', 'checkout', '-q', tag);
  try {
    const out = execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--unshare-net', '--unshare-pid', '--die-with-parent', '--new-session',
      process.execPath, join(here, 'edge-sim.cjs'), repo, String(calls)], { encoding: 'utf8' });
    return out.trim().split('\n').map((l) => JSON.parse(l));
  } finally {
    git('-c', 'advice.detachedHead=false', 'checkout', '-q', head);
  }
}

const good = { tag: GOOD, sha: sha(GOOD) }, bad = { tag: BAD, sha: sha(BAD) };
const deployedAt = date(BAD);
const t = (offsetSec: number) => new Date(Date.parse(deployedAt) + offsetSec * 1000).toISOString();
const route = 'POST /api/orders/:id';
const logs: object[] = [];
const emit = (rel: typeof good, results: ReturnType<typeof runRelease>, from: number) => results.forEach((r, i) => logs.push({
  ts: t(from + i * 20), level: r.ok ? 'info' : 'error', event: 'request', release: rel.sha.slice(0, 7), route, status: r.ok ? 200 : 500, ...(r.error ? { error: r.error } : {}),
}));
emit(good, runRelease(GOOD, 30), -30 * 20 - 60); // the half hour before the deploy
emit(bad, runRelease(BAD, 30), 30);              // the ten minutes after
writeFileSync(join(ws, 'logs.jsonl'), logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
writeFileSync(join(ws, 'deploys.jsonl'), [
  { ts: date(GOOD), sha: good.sha, shortSha: good.sha.slice(0, 7), env: 'production' },
  { ts: deployedAt, sha: bad.sha, shortSha: bad.sha.slice(0, 7), env: 'production' },
].map((d) => JSON.stringify(d)).join('\n') + '\n');
const errors = logs.filter((l: any) => l.status === 500).length;
console.log(`staged ${logs.length} requests: ${good.tag} ok=${30 - 0}, ${bad.tag} errors=${errors}`);

const alert: Alert = {
  id: `outside_object_inspect_${Date.now().toString(36)}`, ts: t(30 + 30 * 20), service: 'edge-orders', env: 'production', severity: 'high',
  title: 'Edge function errors after dependency upgrade', release: bad.sha.slice(0, 7),
  signal: { route, errorRate: errors / 30, window: '10m', threshold: 0.05 },
  repo, logFile: join(ws, 'logs.jsonl'), deploysFile: join(ws, 'deploys.jsonl'),
  testCommand: [join(ws, 'node_modules/.bin/tape'), 'test/*.js'],
};
const started = performance.now();
const report = await investigate(alert, (e) => {
  if (e.type === 'step' && e.status !== 'running') console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(5)}s ${e.status.padEnd(7)} ${e.step}${e.detail ? `  ${e.detail}` : ''}`);
  if (e.type === 'test_run') console.log(`        ${e.run.passed ? 'PASS' : 'FAIL'} ${e.run.label} @ ${e.run.sha.slice(0, 7)} [${e.run.isolation}]`);
}, { archiveDir: join(ws, 'archive.git') });
writeFileSync(join(ws, 'result.json'), JSON.stringify({ alert, report }, null, 2));
const o = report.outcome;
console.log(`\noutcome: ${o.status}  confirmed: ${o.confirmedSha?.slice(0, 7) ?? 'none'}  expected: 431bab2  fix: ${o.fixReadiness}  ${(report.durationMs / 1000).toFixed(1)}s`);
for (const r of o.reasons) console.log(` - ${r}`);
