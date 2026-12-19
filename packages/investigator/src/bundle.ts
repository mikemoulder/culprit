// The evidence bundle: what an on-call engineer takes away from a case. A postmortem, a manifest of
// every recorded fact (full revision IDs, commands, outputs), the repro test, the patch, and a
// script that checks the proof without Culprit. Built only from what the case recorded; secrets and
// local paths are removed.
import { gzipSync } from 'node:zlib';
import { homedir } from 'node:os';
import { OUTCOME_LABEL, countTests, parseFailures } from './proof.js';
import type { Alert, ErrorSignature, InvestigationEvent, Report, TestRun } from './types.js';

export interface CaseRecord { id: string; alert: Alert; report: Report; events: InvestigationEvent[] }
export interface BundleFile { path: string; content: string }
interface Omitted { repro?: string; patch?: string }

const SECRET_PATTERNS = [
  /fw_[A-Za-z0-9]{12,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /github_pat_[A-Za-z0-9_]{20,}/g, /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g, /(Bearer|token)\s+[A-Za-z0-9._-]{16,}/gi,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g, /https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/[A-Za-z0-9/_-]+/g,
];
const SECRET_ENV = ['FIREWORKS_API_KEY', 'GITHUB_TOKEN', 'SENTRY_CLIENT_SECRET', 'CULPRIT_NOTIFY_URL'];

/** Remove secrets and machine-specific paths: the repo becomes <repo>, a test checkout <checkout>. */
export function scrub(text: string, repo?: string): string {
  let s = text;
  for (const k of SECRET_ENV) { const v = process.env[k]; if (v && v.length >= 8) s = s.split(v).join('<redacted>'); }
  for (const re of SECRET_PATTERNS) s = s.replace(re, '<redacted>');
  s = s.replace(/(?:file:\/\/)?\/[^\s'"`()]*?\.culprit-work\/[^/\s'"`()]+\/[^/\s'"`()]+/g, '<checkout>');
  if (repo) s = s.split(`file://${repo}`).join('<repo>').split(repo).join('<repo>');
  const home = homedir();
  s = s.replace(/(?:file:\/\/)?\/(?:var\/)?tmp\/[^\s'"`()]*/g, (m) => `<tmp>/${m.split('/').pop()}`);
  if (home && home !== '/') s = s.split(home).join('~');
  return s;
}

const short = (s?: string) => s?.slice(0, 7) ?? '';
const fence = (code: string, lang = '') => `\`\`\`${lang}\n${code.replace(/\n$/, '')}\n\`\`\``;
/** Single-quote for bash, always: recorded values (error names, test names, paths) are untrusted. */
const quote = (a: string | undefined) => `'${(a ?? '').replace(/'/g, `'\\''`)}'`;

function signature(events: InvestigationEvent[]): ErrorSignature | undefined {
  const e = events.find((x) => x.type === 'signatures') as Extract<InvestigationEvent, { type: 'signatures' }> | undefined;
  return e?.items[0];
}

function runFile(i: number, r: TestRun) { return `runs/${String(i + 1).padStart(2, '0')}-${r.role ?? 'attempt'}-${short(r.sha)}.txt`; }

export function buildBundle(c: CaseRecord, now = new Date()): BundleFile[] {
  const r = c.report, o = r.outcome, sig = signature(c.events);
  const repo = c.alert.repo;
  const proof = (r.proofRuns ?? []).filter((x) => x.role);
  const suiteCmd = c.alert.testCommand ?? ['npm', 'test', '--silent'];
  const files: (BundleFile & { exact?: boolean })[] = [];
  const why = 'left out: it contains text that looks like a local path or a secret, and an altered copy would not match the verified tree';
  const omitted: Omitted = {
    repro: r.reproTest && scrub(r.reproTest.code, repo) !== r.reproTest.code ? why : undefined,
    patch: r.fix && scrub(r.fix.diff, repo) !== r.fix.diff ? why : undefined,
  };

  // Manifest: every recorded fact, full revision IDs.
  const manifest = {
    generatedAt: now.toISOString(),
    generatedFrom: 'the case as Culprit recorded it; nothing re-run when this bundle was made',
    case: { id: c.id, service: c.alert.service, env: c.alert.env, title: c.alert.title, alertAt: c.alert.ts, release: c.alert.release, route: c.alert.signal.route },
    outcome: { status: o.status, label: OUTCOME_LABEL[o.status], headline: o.headline, causeConfidence: o.causeConfidence, fixReadiness: o.fixReadiness, reasons: o.reasons, leading: o.leading, nextChecks: o.nextChecks },
    revisions: { deploy: r.deploySha, confirmed: o.confirmedSha, suspected: o.suspectedSha ?? r.suspectSha, parent: r.parentSha ?? o.parentSha },
    error: sig ? { name: sig.name, code: sig.code, message: sig.message, count: sig.count, firstSeen: sig.firstSeen, lastSeen: sig.lastSeen, byRelease: sig.releases, stackFiles: sig.stackFiles } : undefined,
    proofRuns: proof.map((x, i) => ({ role: x.role, label: x.label, sha: x.sha, passed: x.passed, exitCode: x.exitCode, durationMs: x.durationMs, isolation: x.isolation, patched: x.patched ?? false, command: x.command ?? (x.role?.endsWith('suite') ? suiteCmd : ['node', '--test', r.reproTest?.path ?? '<repro>']), commandRecorded: Boolean(x.command), tests: countTests(x.output), failures: parseFailures(x.output), output: runFile(i, x) })),
    reproTest: r.reproTest ? { path: r.reproTest.path, file: omitted.repro ? undefined : `repro/${r.reproTest.path}`, omitted: omitted.repro } : undefined,
    fix: r.fix ? { file: omitted.patch ? undefined : 'fix.patch', omitted: omitted.patch, files: r.fix.files, summary: r.fix.summary, treeHash: o.fixCheck?.treeHash ?? r.fix.treeHash, treeHashMeans: 'git write-tree of the failing deploy with fix.patch applied and the repro test added' } : undefined,
    suiteCommand: suiteCmd,
    ciGap: r.ciGap,
    hypotheses: r.hypotheses.map((h) => ({ claim: h.title, kind: h.kind, status: h.status, suspectSha: h.suspectSha, evidence: h.evidence.map((e) => ({ supports: e.unknown ? 'unknown' : e.supports, summary: e.summary })), modelProposals: h.proposals })),
    models: [...new Set((r.llmCalls ?? []).map((x) => x.servedModel))],
    durationMs: r.durationMs,
  };
  files.push({ path: 'manifest.json', content: JSON.stringify(manifest, null, 2) + '\n' });
  proof.forEach((x, i) => files.push({ path: runFile(i, x), content: `# ${x.label}\n# role: ${x.role}  sha: ${x.sha}  result: ${x.passed ? 'pass' : 'fail'}  exit: ${x.exitCode ?? '-'}  isolation: ${x.isolation ?? '-'}\n# command: ${(x.command ?? []).map(quote).join(' ') || '(not recorded)'}\n\n${x.output}` }));
  // The repro test and the patch must be byte-exact or the tree hash cannot match. If scrubbing would
  // change them (a path or something secret-shaped in the source), leave them out and say so.
  const patchText = r.fix ? (r.fix.diff.endsWith('\n') ? r.fix.diff : r.fix.diff + '\n') : undefined;
  if (r.reproTest && omitted.repro === undefined) files.push({ path: `repro/${r.reproTest.path}`, content: r.reproTest.code, exact: true });
  if (patchText && omitted.patch === undefined) files.push({ path: 'fix.patch', content: patchText, exact: true });

  files.push({ path: 'postmortem.md', content: postmortem(c, sig, proof) });
  files.push({ path: 'verify.sh', content: o.confirmedSha ? verifyProof(c, suiteCmd, omitted) : verifyRefusal(c, sig) });
  files.push({ path: 'README.md', content: readme(c, omitted) });
  return files.map((f) => ({ path: f.path, content: f.exact ? f.content : scrub(f.content, repo) }));
}

function postmortem(c: CaseRecord, sig: ErrorSignature | undefined, proof: TestRun[]): string {
  const r = c.report, o = r.outcome;
  const confirmed = o.confirmedSha;
  const L: string[] = [];
  L.push(`# Postmortem: ${c.alert.title}`, '');
  L.push(`Service \`${c.alert.service}\` (${c.alert.env}), alert ${c.id} at ${c.alert.ts}. Outcome: **${OUTCOME_LABEL[o.status]}**. ${o.headline}`, '');
  L.push('_Written from the facts Culprit recorded for this case. Each statement below comes from a recorded log, deploy, commit or test run; see manifest.json._', '');

  L.push('## Impact', '');
  if (sig) {
    L.push(`- ${sig.count} failed requests with \`${sig.name}${sig.code ? ` (${sig.code})` : ''}: ${sig.message}\` on ${c.alert.signal.route ?? 'the alerted route'}.`);
    L.push(`- First seen ${sig.firstSeen}, last seen ${sig.lastSeen}. By release: ${Object.entries(sig.releases).map(([k, v]) => `${k}: ${v}`).join(', ')}.`);
  } else L.push('- No server errors were found in the logs for this alert.');
  L.push(`- Alert error rate ${c.alert.signal.errorRate} against a threshold of ${c.alert.signal.threshold}.`, '');

  L.push('## Timeline (UTC)', '');
  for (const t of r.timeline) L.push(`- ${t.ts.replace('T', ' ').slice(0, 19)}  ${t.title}`);
  L.push('');

  L.push('## Cause', '');
  if (confirmed) {
    L.push(`**${short(confirmed)}** "${r.suspectSubject}"${r.suspectAuthor ? ` by ${r.suspectAuthor}` : ''} (\`${confirmed}\`).`, '');
    L.push('Proof (each run in a fresh checkout):', '');
    const suiteCmd = c.alert.testCommand ?? ['npm', 'test', '--silent'];
    L.push('| Run | Revision | Result | Command |', '|---|---|---|---|');
    for (const x of proof) {
      const cmd = x.command ?? (x.role?.endsWith('suite') ? suiteCmd : ['node', '--test', r.reproTest?.path ?? '<repro>']);
      L.push(`| ${x.label} | \`${short(x.sha)}\`${x.patched ? ' + fix' : ''} | ${x.passed ? 'pass' : 'fail'} | \`${cmd.join(' ')}\`${x.command ? '' : ' (derived)'} |`);
    }
    L.push('');
  } else {
    L.push('No commit is confirmed as the cause.', '');
    if (o.leading) L.push(`The evidence favours **${o.leading.title.toLowerCase()}**: ${o.leading.evidence.join('; ')}. This is not proven.`, '');
  }
  L.push('Why:', '', ...o.reasons.map((x) => `- ${x}`), '');

  L.push('## What was checked', '');
  L.push('| Claim | Status | Evidence |', '|---|---|---|');
  for (const h of r.hypotheses) L.push(`| ${h.title.replace(/\|/g, '\\|')} | ${h.status} | ${h.evidence.map((e) => `${e.unknown ? '?' : e.supports ? '+' : '−'} ${e.summary}`).join('<br>').replace(/\|/g, '\\|')} |`);
  L.push('');

  L.push('## Fix', '');
  if (r.fix && o.fixReadiness === 'verified') {
    L.push(`Verified on a clean checkout: the repro test \`${r.reproTest?.path}\` and the full suite pass with \`fix.patch\` applied. Files: ${r.fix.files.join(', ')}. Tree hash \`${o.fixCheck?.treeHash}\`.`, '');
    L.push(fence(r.fix.diff, 'diff'), '');
  } else if (confirmed) L.push(`No verified fix. ${o.reasons.at(-1) ?? ''} Roll back ${short(r.deploySha)} or fix by hand; the repro test shows when it is fixed.`, '');
  else L.push('None: without a confirmed cause there is nothing in the code to fix.', '');

  if (r.ciGap) {
    L.push('## Why CI missed it', '');
    if (r.ciGap.suite) L.push(`- The existing suite ${r.ciGap.suite.passed ? 'passed' : 'failed'} on the failing deploy${r.ciGap.suite.tests != null ? ` (${r.ciGap.suite.tests} tests)` : ''}.`);
    L.push(r.ciGap.closest ? `- Closest existing test: \`${r.ciGap.closest.path}\`, which imports ${r.ciGap.closest.imports.map((f) => `\`${f}\``).join(', ')}.` : '- No existing test imports the changed files or the failing stack.');
    for (const a of r.ciGap.allowances) L.push(`- \`${a.file}:${a.line}\` ${a.note}: \`${a.code}\``);
    L.push('');
  }

  L.push('## Prevention', '');
  const prevent: string[] = [];
  if (r.reproTest && confirmed) prevent.push(`Keep \`${r.reproTest.path}\` in the suite: it fails on ${short(confirmed)} and passes with the fix.`);
  for (const a of r.ciGap?.allowances ?? []) {
    if (a.kind === 'tolerance') prevent.push(`Review the tolerance at \`${a.file}:${a.line}\`: it accepts a value that is not exact.`);
    if (a.kind === 'stub') prevent.push(`Add a test that runs the real code replaced by the stub at \`${a.file}:${a.line}\`, or a contract test for the inputs it accepts.`);
  }
  for (const n of o.nextChecks ?? []) prevent.push(n);
  L.push(...(prevent.length ? prevent.map((x) => `- ${x}`) : ['- Nothing specific follows from the recorded evidence.']), '');

  L.push('## Check it yourself', '', 'See README.md and run `verify.sh`. It needs git and Node, not Culprit.', '');
  return L.join('\n');
}

const UNSANDBOXED = [
  '# WARNING: this runs the repro test in repro/ (written by a model) and the project\'s own suite on',
  '# your machine, without a sandbox. Read repro/ before running it.',
];

function verifyProof(c: CaseRecord, suite: string[], omitted: Omitted): string {
  const r = c.report, o = r.outcome, path = r.reproTest!.path;
  const parent = r.parentSha ?? o.parentSha;
  const sus = (r.proofRuns ?? []).find((x) => x.role === 'suspect');
  const failName = sus ? parseFailures(sus.output)[0]?.name : undefined;
  const L = [
    '#!/usr/bin/env bash',
    `# Checks Culprit's proof for ${c.id} without Culprit. Run it from inside a clone of the repository`,
    `# that contains ${o.confirmedSha}.`,
    '# It works in a temporary git worktree that is removed on exit: it never checks out, writes or',
    '# deletes anything in your working tree.',
    ...UNSANDBOXED,
    'set -u',
    'unset NODE_TEST_CONTEXT  # set when run from inside another node --test; the tests below must report on their own',
    'B="$(cd "$(dirname "$0")" && pwd)"',
    `REPRO=${quote(path)}`,
    'pass=0; fail=0; skipped=0',
    "check() { if [ \"$1\" = \"$2\" ]; then printf 'ok    %s\\n' \"$3\"; pass=$((pass+1)); else printf 'FAIL  %s (expected %s, got %s)\\n' \"$3\" \"$2\" \"$1\"; fail=$((fail+1)); fi; }",
  ];
  if (omitted.repro) {
    L.push(`printf '%s\\n' ${quote(`SKIP  The repro test was ${omitted.repro}. Nothing in this proof can be checked from this bundle; see manifest.json.`)}`, 'exit 2', '');
    return L.join('\n');
  }
  L.push(
    'REPO="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "Run this from inside a clone of the repository." >&2; exit 2; }',
    'W="$(mktemp -d)"; T="$W/wt"',
    'cleanup() { git -C "$REPO" worktree remove --force "$T" >/dev/null 2>&1; rm -rf "$W"; git -C "$REPO" worktree prune >/dev/null 2>&1; }',
    'trap cleanup EXIT',
    `git -C "$REPO" worktree add -q --detach "$T" ${quote(r.deploySha ?? o.confirmedSha)} 2>/dev/null || { printf 'FAIL  %s is not in this clone\\n' ${quote(r.deploySha ?? o.confirmedSha)}; exit 1; }`,
    '[ -d "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$T/node_modules"  # dependencies, if the project has any',
    'repro_at() {',
    '  git -C "$T" checkout -q --force --detach "$1" 2>/dev/null || { echo missing; return; }',
    '  mkdir -p "$T/$(dirname "$REPRO")"; cp "$B/repro/$REPRO" "$T/$REPRO"',
    '  out="$(cd "$T" && node --test "$REPRO" 2>&1)"; code=$?',
    '  rm -f "$T/$REPRO"; git -C "$T" reset -q --hard',
    '  if [ $code -eq 0 ]; then echo pass; elif [ -n "${2:-}" ] && ! printf "%s" "$out" | grep -qF -- "$2"; then echo fail-other; else echo fail; fi',
    '}',
    `check "$(repro_at ${quote(parent)})" pass ${quote(`repro test passes on the parent ${short(parent)}`)}`,
    `check "$(repro_at ${quote(o.confirmedSha)} ${quote(failName)})" fail ${quote(`repro test fails on ${short(o.confirmedSha)}${failName ? ` with ${failName}` : ''}`)}`,
  );
  if (r.deploySha && r.deploySha !== o.confirmedSha) L.push(`check "$(repro_at ${quote(r.deploySha)} ${quote(failName)})" fail ${quote(`repro test fails on the failing deploy ${short(r.deploySha)}`)}`);
  if (r.fix && o.fixReadiness === 'verified') {
    if (omitted.patch) L.push(`printf '%s\\n' ${quote(`SKIP  fix.patch was ${omitted.patch}. The fix cannot be checked from this bundle.`)}`, 'skipped=1');
    else L.push(
      `git -C "$T" checkout -q --force --detach ${quote(r.deploySha)}`,
      'if git -C "$T" apply --index --whitespace=nowarn "$B/fix.patch" 2>/dev/null; then',
      '  mkdir -p "$T/$(dirname "$REPRO")"; cp "$B/repro/$REPRO" "$T/$REPRO"; git -C "$T" add -- "$REPRO"',
      `  check "$(git -C "$T" write-tree)" ${quote(o.fixCheck?.treeHash)} 'patched tree matches the verified tree'`,
      '  check "$( (cd "$T" && node --test "$REPRO") >/dev/null 2>&1 && echo pass || echo fail)" pass \'repro test passes with the fix\'',
      `  check "$( (cd "$T" && ${suite.map(quote).join(' ')}) >/dev/null 2>&1 && echo pass || echo fail)" pass 'the full suite passes with the fix'`,
      'else',
      `  check 'does not apply' applies ${quote(`fix.patch applies to the failing deploy ${short(r.deploySha)}`)}`,
      'fi',
    );
  }
  L.push(
    'printf \'%s checks passed, %s failed\\n\' "$pass" "$fail"',
    '[ $fail -eq 0 ] || exit 1',
    '[ $skipped -eq 0 ] || { echo "Incomplete: part of the proof was left out of this bundle."; exit 2; }',
    '',
  );
  return L.join('\n');
}

function verifyRefusal(c: CaseRecord, sig: ErrorSignature | undefined): string {
  const r = c.report;
  const deploys = r.timeline.filter((t) => t.kind === 'deploy');
  const bad = deploys.at(-1), prev = deploys.at(-2);
  const L = [
    '#!/usr/bin/env bash',
    `# Checks the evidence behind Culprit's refusal for ${c.id} without Culprit. It only reads the log`,
    '# file you give it; it runs no project code and changes nothing.',
    "# Usage: verify.sh <the service's JSON-lines log file>",
    'set -u',
    'L="${1:?usage: verify.sh <log file>}"',
    'pass=0; fail=0',
    "more_than_zero() { if [ \"$1\" -gt 0 ]; then printf 'ok    %s (%s)\\n' \"$2\" \"$1\"; pass=$((pass+1)); else printf 'FAIL  %s (found none)\\n' \"$2\"; fail=$((fail+1)); fi; }",
    'count() { grep -F -- "$1" "$L" | grep -cF -- "$2"; }',
    'first_ts() { grep -F -- "$1" "$L" | grep -E -- "$2" | head -1 | grep -o \'"ts":"[^"]*"\'; }',
  ];
  if (sig) {
    const err = `"name":"${sig.name}"`;
    if (prev) L.push(`more_than_zero "$(count ${quote(`"release":"${short(prev.ref)}"`)} ${quote(err)})" ${quote(`${sig.name} already occurs on the previous release ${short(prev.ref)}`)}`);
    if (bad) L.push(`more_than_zero "$(count ${quote(`"release":"${short(bad.ref)}"`)} ${quote(err)})" ${quote(`${sig.name} occurs on the failing release ${short(bad.ref)}`)}`);
    L.push(`printf 'first %s: %s  (deploy of %s at %s)\\n' ${quote(sig.name)} "$(first_ts ${quote(err)} .)" ${quote(short(bad?.ref))} ${quote(bad?.ts ?? '?')}`);
  } else {
    L.push(`n="$(grep -cE '"status":5[0-9][0-9]' "$L")"; if [ "$n" -eq 0 ]; then echo "ok    no server errors in the log"; pass=$((pass+1)); else echo "FAIL  $n server errors in the log"; fail=$((fail+1)); fi`);
  }
  if (r.outcome.leading?.kind === 'infrastructure') {
    L.push(`more_than_zero "$(grep -F '"upstream"' "$L" | grep -cE '"status":5[0-9][0-9]|"error":')" 'calls to a dependency failed'`);
    L.push(`printf 'first failed dependency call: %s\\n' "$(first_ts '"upstream"' '"status":5[0-9][0-9]|"error":')"`);
  }
  L.push('printf \'%s checks passed, %s failed\\n\' "$pass" "$fail"', '[ $fail -eq 0 ]', '');
  return L.join('\n');
}

function readme(c: CaseRecord, omitted: Omitted): string {
  const o = c.report.outcome;
  return [
    `# Evidence bundle: ${c.id}`, '',
    `${c.alert.title}. Outcome: ${OUTCOME_LABEL[o.status]}.`, '',
    '- `postmortem.md`: timeline, impact, cause, fix, why CI missed it, prevention.',
    '- `manifest.json`: every recorded fact, with full revision IDs, commands and test counts.',
    '- `runs/`: the output of each proof run.',
    ...(c.report.reproTest && !omitted.repro ? ['- `repro/`: the reproducing test.'] : []),
    ...(c.report.fix && !omitted.patch ? ['- `fix.patch`: the verified patch.'] : []),
    '- `verify.sh`: checks the result without Culprit.', '',
    '## Check it yourself', '',
    ...(o.confirmedSha
      ? ['Needs git and Node. From inside a clone of the repository:', '', fence(`bash /path/to/this/bundle/verify.sh`, 'bash'), '',
        'It works in a temporary git worktree, removed on exit, so your working tree is never touched. There it runs the repro test on the parent, the guilty commit and the failing deploy, then applies `fix.patch`, compares the tree hash with the verified one, and runs the repro test and the full suite. Exit status: 0 all checks passed, 1 a check failed, 2 part of the proof is missing from the bundle.', '',
        '**It runs code on your machine without a sandbox:** the repro test in `repro/`, which a model wrote, and the project\'s suite. Read `repro/` first.',
        ...(omitted.repro ? ['', `**The repro test was ${omitted.repro}.**`] : []),
        ...(omitted.patch ? ['', `**fix.patch was ${omitted.patch}.**`] : [])]
      : ['Needs the service\'s log file:', '', fence('bash verify.sh /path/to/service.log.jsonl', 'bash'), '',
        'It counts the error on the previous and the failing release and shows when the error and any failing dependency calls began.']),
    '', 'Paths on the machine that ran Culprit are shown as `<repo>`, `<checkout>`, `<tmp>` or `~`; secrets are removed.', '',
  ].join('\n');
}

/** A gzipped ustar archive of the files under `root/`. */
export function tarGz(files: BundleFile[], root: string): Buffer {
  const blocks: Buffer[] = [];
  const now = Math.floor(Date.now() / 1000);
  for (const f of files) {
    const name = `${root}/${f.path}`;
    const body = Buffer.from(f.content, 'utf8');
    const h = Buffer.alloc(512);
    let prefix = '', base = name;
    if (Buffer.byteLength(name) > 100) { const cut = name.lastIndexOf('/', 154); prefix = name.slice(0, cut); base = name.slice(cut + 1); }
    if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long for tar: ${name}`);
    h.write(base, 0, 'utf8');
    h.write((f.path.endsWith('.sh') ? '0000755' : '0000644') + '\0', 100);
    h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write(now.toString(8).padStart(11, '0') + '\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0' + '00', 257);
    h.write(prefix, 345, 'utf8');
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
