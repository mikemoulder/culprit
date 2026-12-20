#!/usr/bin/env node
// The `culprit` command of the culprit-ai package.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { InputError, investigate, writeCaseFile } from './api.js';
import { buildDemo } from './demo.js';
import { EXIT, TEMP_PROBE_BYTES, checkInputs, exitCodeFor, parseCommandLine, type CheckedInput, type InputProblem } from './inputs.js';
import { summaryLabel } from './github.js';
import { OUTCOME_LABEL } from './proof.js';
import { finalLine, modelsLine, plural } from './terminal.js';
import type { InvestigationEvent, Report } from './types.js';

const HELP = `culprit: find the commit that broke a Node.js service, prove it with a test, and check a fix.

Usage
  culprit investigate --logs <file> --deploys <file> --title <text> [options] -- <test command>
  culprit demo        run one made-up incident in a temp folder, to see what Culprit does

  culprit investigate --logs app.jsonl --deploys deploys.jsonl --title "Checkout failing" -- npm test

Options
  --repo <dir>          the service's git repository (default: the current folder)
  --release <sha>       the failing release (default: the latest deploy)
  --route <route>       the failing route as the logs write it, e.g. "POST /checkout"
                        (default: the route with the most server errors)
  --at <time>           when the incident was noticed, ISO 8601 (default: now)
  --out <dir>           where to write the case file (default: ~/.culprit/cases/<case id>)
  --check               check the inputs and stop, before any model call or test run
  --json                print only the report as JSON on stdout; progress goes to stderr
  --allow-unsandboxed   run the tests without bubblewrap (see Safety)
  -h, --help            show this help
  -v, --version         show the version

Input files (JSON lines, one object per line)
  logs     {"ts":"2026-12-20T10:01:02Z","release":"42faafe","route":"POST /checkout","status":500,
            "error":{"name":"TypeError","message":"...","stack":"..."}}
  deploys  {"ts":"2026-12-20T09:58:00Z","sha":"42faafe"}

Exit codes
  0  cause proven (a test fails on the commit and passes on its parent)
  3  no cause confirmed: a valid answer; the reasons and next checks say why
  2  bad input: nothing was run; the messages name the file, the line and the fix
  1  failure: the investigation could not finish (for example the model service was unreachable)

What is sent where
  Culprit calls Fireworks AI (model "auto") with FIREWORKS_API_KEY. It sends log excerpts, commit
  messages and diffs, and source and test files from the repository. Proof is decided on your
  machine from test runs, never by the model. The key is never printed or written to the case file.

Safety
  Culprit runs test code that a model wrote. It runs it in bubblewrap (no network, home folders
  hidden, read-only filesystem except the test checkout). Where bubblewrap cannot start, Culprit
  refuses unless you pass --allow-unsandboxed. Your repository is only read: Culprit works in a
  private clone in the system temp folder, and your working tree, branch and index do not change.
`;

/** Quote for a POSIX shell only when needed, so the printed command can be pasted. */
const quoteArg = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

function version(): string {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return 'unknown'; }
}

function printProblems(problems: InputProblem[], warnings: string[], out: NodeJS.WriteStream) {
  for (const p of problems) {
    out.write(`error: ${p.file ? `${p.file}${p.line ? `:${p.line}` : ''}: ` : ''}${p.message}\n  fix: ${p.fix}\n`);
  }
  for (const w of warnings) out.write(`warning: ${w}\n`);
}

function summarizeCheck(c: CheckedInput): string[] {
  const rd = c.releaseDeploy!;
  return [
    `repository   ${c.repo}`,
    `release      ${rd.shortSha} (deployed ${rd.ts})${c.previousDeploy ? `, previous deploy ${c.previousDeploy.shortSha}` : ''}`,
    `suspects     ${c.candidates === undefined ? '? commits' : plural(c.candidates, 'commit')}`,
    `logs         ${plural(c.logs.length, 'line')}, ${plural(c.serverErrors, 'server error')}${c.route ? ` on ${c.route}` : ''}`,
    `incident at  ${c.at}`,
    `sandbox      ${c.sandbox === 'bwrap' ? 'bubblewrap' : 'NONE (--allow-unsandboxed)'}`,
    `model key    ${c.key ? `found (${c.key})` : 'not needed for --check'}`,
    ...(c.temp ? [`temp folder  ${c.temp.dir} (${c.temp.ok ? `room for ${TEMP_PROBE_BYTES / 1024 / 1024} MB` : `no room: ${c.temp.code}`})`] : []),
  ];
}

async function main(argv: string[]): Promise<number> {
  const cl = parseCommandLine(argv);
  if (cl.command === 'version') { process.stdout.write(version() + '\n'); return 0; }
  if (cl.command === 'help') {
    if (cl.errors.length) { process.stderr.write(cl.errors.map((e) => `error: ${e}\n`).join('') + 'Run culprit --help for usage.\n'); return EXIT.badInput; }
    process.stdout.write(HELP);
    return 0;
  }
  if (cl.command === 'demo') {
    const given = Object.keys(cl.input).filter((x) => x !== 'test' || cl.input.test?.length);
    if (given.length) cl.errors.push(`culprit demo makes its own repository and evidence; it takes only --out, --json, --check and --allow-unsandboxed (got ${given.map((x) => (x === 'test' ? 'a test command' : `--${x}`)).join(', ')})`);
  }
  if (cl.errors.length) { process.stderr.write(cl.errors.map((e) => `error: ${e}\n`).join('') + 'Run culprit --help for usage.\n'); return EXIT.badInput; }

  const out = cl.json ? process.stderr : process.stdout;
  const color = out.isTTY && !process.env.NO_COLOR;
  const k = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const dim = k('2'), bold = k('1'), red = k('31'), green = k('32'), yellow = k('33');
  let input = { ...cl.input, test: cl.input.test ?? [] } as Parameters<typeof investigate>[0];
  if (cl.command === 'demo') {
    const demo = buildDemo();
    input = demo.input;
    out.write(`Demo: a small made-up shop with a bug planted in its last deploy. Its repository, logs and deploy\nrecords are in ${demo.dir} (yours to inspect or delete). The investigation below is real.\n\n`);
  }

  const checked = checkInputs(input, { allowUnsandboxed: cl.allowUnsandboxed, requireKey: !cl.check });
  if (!checked.ok) { printProblems(checked.problems, [], process.stderr); return EXIT.badInput; }
  if (cl.check) {
    if (cl.json) process.stdout.write(JSON.stringify({ ok: true, warnings: checked.warnings, repo: checked.repo, release: checked.releaseDeploy?.sha, previous: checked.previousDeploy?.sha, candidates: checked.candidates, route: checked.route ?? null, serverErrors: checked.serverErrors, at: checked.at, sandbox: checked.sandbox, key: Boolean(checked.key) }, null, 2) + '\n');
    else { out.write(`Inputs OK\n${summarizeCheck(checked).map((l) => `  ${l}`).join('\n')}\n`); printProblems([], checked.warnings, out); }
    return 0;
  }
  printProblems([], checked.warnings, process.stderr);
  if (checked.sandbox === 'unsandboxed') process.stderr.write('warning: running model-written tests WITHOUT a sandbox (--allow-unsandboxed). They can read your files and use the network.\n');

  // Temporary work lives in the system temp folder and is removed on every exit, Ctrl+C included.
  const work = mkdtempSync(join(tmpdir(), 'culprit-'));
  let cleaned = false;
  const clean = () => { if (!cleaned) { cleaned = true; rmSync(work, { recursive: true, force: true }); } };
  const onSignal = (sig: NodeJS.Signals) => {
    process.stderr.write(`\nStopped (${sig}). Removing temporary files; your repository was not changed.\n`);
    clean();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const t0 = performance.now();
  const clock = () => dim(`${((performance.now() - t0) / 1000).toFixed(1).padStart(5)}s`);
  out.write(`${bold('Culprit')} investigating ${bold(input.title)} (release ${checked.releaseDeploy!.shortSha}, ${checked.candidates === undefined ? '? suspect commits' : plural(checked.candidates, 'suspect commit')})\n`);
  const progress = (e: InvestigationEvent) => {
    if (e.type === 'step' && e.status !== 'running') out.write(`${clock()} ${e.status === 'done' ? '✓' : e.status === 'skipped' ? '–' : red('✗')} ${e.step}${e.detail ? dim(` ${e.detail}`) : ''}\n`);
    else if (e.type === 'step') out.write(`${clock()} ▶ ${e.step}\n`);
    // Attempts are emitted as they happen and recorded again with a role when they count as proof: show the proof runs.
    else if (e.type === 'test_run' && e.run.role) out.write(`        ${e.run.passed ? green('PASS') : red('FAIL')} ${e.run.label} @ ${e.run.sha.slice(0, 7)} ${dim(`(${e.run.durationMs}ms)`)}\n`);
    else if (e.type === 'hypothesis' && e.item.status !== 'open') out.write(`        ${dim(e.item.status.padEnd(10))} ${e.item.title}\n`);
  };

  let result;
  try {
    result = await investigate(input, { onEvent: progress, allowUnsandboxed: cl.allowUnsandboxed, workDir: work });
  } catch (err) {
    if (err instanceof InputError) { printProblems(err.problems, [], process.stderr); return EXIT.badInput; }
    process.stderr.write(`error: the investigation failed: ${(err as Error).message.split('\n')[0]}\n`);
    return EXIT.failure;
  } finally {
    clean();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  const dir = resolve(cl.out ?? join(homedir(), '.culprit', 'cases', result.id));
  writeCaseFile(dir, result.caseFile);
  const r: Report = result.report, o = r.outcome;
  const stopped = result.events.some((e) => e.type === 'step' && e.status === 'failed');
  const tone = result.proven ? green : o.status === 'correlated' ? yellow : red;
  out.write(`\n${bold(tone(OUTCOME_LABEL[o.status].toUpperCase()))} ${dim(`(cause confidence ${o.causeConfidence}, ${(r.durationMs / 1000).toFixed(1)}s)`)}\n`);
  out.write(`${o.headline}\n`);
  if (o.confirmedSha) out.write(`${bold('Cause:')} ${o.confirmedSha.slice(0, 7)} ${r.suspectSubject ?? ''}${r.suspectAuthor ? dim(` by ${r.suspectAuthor}`) : ''}\n`);
  else if (o.suspectedSha) out.write(`${bold('Suspected, not proven:')} ${o.suspectedSha.slice(0, 7)} ${r.suspectSubject ?? ''}\n`);
  if (o.reasons.length) out.write(`\n${bold('Why')}\n${o.reasons.map((x) => `  - ${x}`).join('\n')}\n`);
  if (o.nextChecks?.length) out.write(`\n${bold('Next checks')}\n${o.nextChecks.map((x) => `  - ${x}`).join('\n')}\n`);
  if (r.fix) out.write(`\n${bold('Fix')} ${o.fixReadiness === 'verified' ? green('(passes the repro test and the full suite on a clean checkout)') : yellow('(not verified)')}: ${r.fix.summary}\n  files: ${r.fix.files.join(', ')}\n`);
  out.write(`\n${dim(`${summaryLabel(r)}:`)} ${r.rootCause}\n`);
  const verify = `cd ${quoteArg(checked.repo!)} && ${quoteArg(join(dir, 'verify.sh'))}${o.confirmedSha ? '' : ` ${quoteArg(resolve(input.logs))}`}`;
  out.write(`\nCase file: ${dir}\n  check it without Culprit: ${verify}\n`);
  // The last lines on screen: which models served the run, the outcome in one line, and the case file.
  const models = modelsLine(r.llmCalls ?? [], r.durationMs);
  if (models) out.write(`\n${models}\n`);
  out.write(`\n${bold(tone(finalLine(r)))}\n${dir}\n`);
  if (cl.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  return exitCodeFor(o.status, stopped);
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
  process.stderr.write(`error: ${(err as Error).message}\n`);
  process.exitCode = EXIT.failure;
});
