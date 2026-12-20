import { posix } from 'node:path';
import type { Hypothesis, InvestigationEvent, Outcome, Report, RunRef, RunRole, TestRun } from './types.js';

/**
 * The proof gate. Everything here is pure: recorded runs in, a verdict out. No surface may
 * decide on its own whether a cause is confirmed or a fix is verified; they all read decideOutcome().
 */

// ── reading test output ─────────────────────────────────────────────────────

export interface Failure { test: string; name?: string; code?: string; message?: string }

/** Failing test cases from node:test TAP output. Suites that fail only because a child failed are skipped. */
export function parseFailures(output: string): Failure[] {
  const lines = output.split('\n');
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)not ok \d+ - (.*?)(?:\s+#\s*(?:SKIP|TODO).*)?$/);
    if (!m) continue;
    const f: Failure = { test: m[2].trim() };
    let suite = false;
    for (let j = i + 1; j < lines.length && !/^\s*\.\.\.\s*$/.test(lines[j]); j++) {
      const kv = lines[j].match(/^\s*(failureType|error|code|name|type):\s*(.*)$/);
      if (!kv) continue;
      const v = unquote(kv[2]);
      if (kv[1] === 'failureType' && v === 'subtestsFailed') suite = true;
      else if (kv[1] === 'type' && v === 'suite') suite = true;
      else if (kv[1] === 'error') f.message = v === '|-' ? (lines[j + 1] ?? '').trim() : v;
      else if (kv[1] === 'code') f.code = v;
      else if (kv[1] === 'name') f.name = v;
    }
    if (!suite) out.push(f);
  }
  return out;
}

const unquote = (v: string) => v.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1').replace(/''/g, "'");

/** Names of test cases that passed. */
export function passedTests(output: string): string[] {
  return [...output.matchAll(/^\s*ok \d+ - (.*?)(?:\s+#\s*(?:SKIP|TODO).*)?$/gm)].map((m) => m[1].trim());
}

/** The `# tests N` totals of every TAP stream in the output (a suite can run node:test files under
 *  another runner, which prints its own summary), or null when no runner got that far. */
export function countTests(output: string): number | null {
  const all = [...output.matchAll(/^# tests (\d+)/gm)];
  return all.length ? all.reduce((n, m) => n + Number(m[1]), 0) : null;
}

/** A run that did not produce a usable result is not evidence of anything. */
export function isBrokenTest(run: TestRun): string | null {
  const o = run.output;
  if (run.spawnError) return `the test process could not start (${run.spawnError})`;
  if (run.timedOut || /killed after \d+ms timeout/.test(o)) return 'the test timed out';
  if (/SyntaxError/.test(o)) return 'the test file has a syntax error';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(o)) return 'the test imports a module that does not exist';
  if (/does not provide an export named/.test(o)) return 'the test imports a name the module does not export';
  if (/# tests 0/.test(o)) return 'the file contains no tests';
  if (!run.passed && countTests(o) === null) return 'the test runner exited without reporting results';
  return null;
}

// ── relevance and matching ──────────────────────────────────────────────────

export interface ProductionError { name: string; code?: string; message: string; stackFiles: string[] }

/** Lowercase, with ids and numbers removed, so the same error from two inputs compares equal. */
export function messageCore(m: string): string {
  return m.toLowerCase().replace(/\b[a-z]+_[0-9a-z]{4,}\b/g, '#').replace(/[0-9a-f]{8,}/g, '#').replace(/-?\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim();
}

/** Repo-relative files a test imports with relative specifiers. */
export function importedFiles(testPath: string, code: string): string[] {
  const dir = posix.dirname(testPath);
  const specs = [...code.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]);
  return [...new Set(specs.map((s) => posix.normalize(posix.join(dir, s))))];
}

export type Relevance = { kind: 'same_error' | 'same_path' | null; detail: string };

/**
 * Is this failure the production failure? Either the test raises the production error itself
 * (same name, and the same code or message), or it fails an assertion in a test that calls code
 * on the production stack trace. The second case matters: in the
 * rounding incident the gateway's PaymentError never runs in a unit test, but an assertion on the
 * amount sent to it does, and that is the same defect.
 */
export function failureRelevance(run: TestRun, prod: ProductionError, test: { path: string; code: string }, pathFiles: string[]): Relevance {
  const fails = parseFailures(run.output);
  if (!fails.length) return { kind: null, detail: 'the run failed without a failing test case' };
  const core = messageCore(prod.message);
  const sameError = (f: Failure) => f.name === prod.name && ((prod.code && f.code === prod.code) || (f.message !== undefined && messageCore(f.message) === core));
  // A specifier may leave out the extension or name a folder's index file.
  const bare = (f: string) => f.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
  const hits = importedFiles(test.path, test.code).filter((f) => pathFiles.some((p) => p === f || bare(p) === bare(f)));
  const verdicts = fails.map((f): Relevance => {
    if (sameError(f)) return { kind: 'same_error', detail: `"${f.test}" fails with ${prod.name}${prod.code ? ` (${prod.code})` : ''}, the production error` };
    if (f.name === 'AssertionError' && hits.length) return { kind: 'same_path', detail: `"${f.test}" fails an assertion while calling ${hits.join(', ')}, which is on the failing path` };
    if (f.name === 'AssertionError') return { kind: null, detail: `"${f.test}" fails an assertion, but the test calls nothing on the failing path (${pathFiles.slice(0, 3).join(', ')})` };
    return { kind: null, detail: `"${f.test}" fails with ${f.name ?? 'an unknown error'}${f.message ? `: ${f.message.slice(0, 120)}` : ''}, not the production ${prod.name}` };
  });
  const bad = verdicts.find((v) => !v.kind);
  if (bad) return bad;
  return verdicts.find((v) => v.kind === 'same_error') ?? verdicts[0];
}

/** Which test cases failed, and with what kind of error. Values may differ between commits; the kind may not. */
export function failureFingerprint(run: TestRun): string {
  return parseFailures(run.output).map((f) => `${f.test}|${f.name ?? ''}|${f.code ?? ''}`).sort().join('\n');
}

export const sameFailure = (a: TestRun, b: TestRun) => {
  const fa = failureFingerprint(a);
  return fa !== '' && fa === failureFingerprint(b);
};

// ── the outcome ─────────────────────────────────────────────────────────────

const REPRO_ROLES: RunRole[] = ['parent', 'suspect', 'deploy', 'bisect', 'last_healthy'];
export const isReproRun = (r: TestRun) => !r.patched && r.role !== undefined && REPRO_ROLES.includes(r.role);

export interface Observations {
  deploySha: string;
  /** Best candidate commit: the bisect result, or the top correlated suspect. */
  suspectedSha?: string;
  parentSha?: string;
  /** Candidate commits in history order, oldest first. */
  order: string[];
  /** The range contains merge commits, so "first failing commit" is less certain. */
  merges: boolean;
  production: ProductionError;
  /** Files on the production failing stack. Never the suspect's own files: that would be circular. */
  pathFiles: string[];
  repro?: { path: string; code: string };
  /** Why there is no reproducing test. */
  reproNote?: string;
  /** Why bisect could not name one commit. */
  bisectNote?: string;
  /** Proof runs only, each with a role. */
  runs: TestRun[];
  fixAttempted: boolean;
  fix?: { treeHash?: string };
  fixNote?: string;
  /** Gaps in scope (e.g. an alert release with no deploy record): stated on every outcome, and they cap confidence. */
  caveats?: string[];
  /** Facts about how the range was chosen: stated on every outcome, without changing confidence. */
  notes?: string[];
  /** Without a confirmed cause: what was ruled out, the favoured explanation and what to check next. */
  context?: { reasons: string[]; leading?: Outcome['leading']; nextChecks?: string[] };
}

const s7 = (sha?: string) => sha?.slice(0, 7) ?? '?';
const ref = (r: TestRun): RunRef => ({ label: r.label, sha: r.sha, passed: r.passed, role: r.role! });

export function decideOutcome(o: Observations): Outcome {
  const core = decideCore(o);
  const out = o.notes?.length ? { ...core, reasons: [...core.reasons, ...o.notes] } : core;
  const caveats = o.caveats ?? [];
  const withContext = out.confirmedSha || !o.context ? out
    : { ...out, reasons: [...out.reasons, ...o.context.reasons], leading: o.context.leading, nextChecks: o.context.nextChecks };
  if (!caveats.length) return withContext;
  return { ...withContext, causeConfidence: withContext.causeConfidence === 'high' ? 'medium' : withContext.causeConfidence, reasons: [...withContext.reasons, ...caveats] };
}

function decideCore(o: Observations): Outcome {
  const base = { deploySha: o.deploySha, suspectedSha: o.suspectedSha, parentSha: o.parentSha, fixReadiness: 'not_attempted' as const };
  const inconclusive = (...reasons: string[]): Outcome => ({ ...base, status: 'inconclusive', causeConfidence: 'low', headline: 'No cause confirmed.', reasons });
  const correlated = (reason: string): Outcome => o.suspectedSha
    ? { ...base, status: 'correlated', causeConfidence: o.order.length > 1 ? 'low' : 'medium', headline: `${s7(o.suspectedSha)} is the likeliest cause, but it is not proven.`, reasons: [reason] }
    : inconclusive(reason);

  if (!o.suspectedSha) return inconclusive(o.reproNote ?? 'No code change in the deploy is supported by the evidence.');
  if (!o.repro) return correlated(o.reproNote ?? 'No reproducing test was written, so the suspect is correlated by timing and the stack trace only.');
  if (o.bisectNote) return inconclusive(o.bisectNote);

  const all = o.runs.filter(isReproRun);
  for (const r of all) {
    // A bisect midpoint that could not run is skipped by bisect itself; the proof runs may not be.
    const problem = r.role === 'bisect' ? null : isBrokenTest(r);
    if (problem) return inconclusive(`The run "${r.label}" at ${s7(r.sha)} is unusable: ${problem}.`);
  }
  const repro = all.filter((r) => !isBrokenTest(r));
  const at = (sha?: string) => repro.filter((r) => sha && r.sha === sha);
  for (const sha of new Set(repro.map((r) => r.sha))) {
    const rs = at(sha);
    if (rs.some((r) => r.passed) && rs.some((r) => !r.passed)) return inconclusive(`The repro test is flaky: it both passed and failed at ${s7(sha)} (${rs.length} runs).`);
  }
  const parentRuns = at(o.parentSha), suspectRuns = at(o.suspectedSha), deployRuns = at(o.deploySha);
  if (!o.parentSha) return inconclusive(`${s7(o.suspectedSha)} has no parent commit to compare against.`);
  if (!parentRuns.length) return inconclusive(`The repro test was never run on the parent ${s7(o.parentSha)}.`);
  if (!parentRuns[0].passed) return inconclusive(`The repro test fails on the parent ${s7(o.parentSha)} too, so it does not isolate ${s7(o.suspectedSha)}.`);
  if (!suspectRuns.length) return inconclusive(`The repro test was never run on the suspect ${s7(o.suspectedSha)}.`);
  if (suspectRuns[0].passed) return inconclusive(`The repro test passes on the suspect ${s7(o.suspectedSha)}.`);
  if (!deployRuns.length) return inconclusive(`The repro test was never run on the failing deploy ${s7(o.deploySha)}.`);
  if (deployRuns[0].passed) return inconclusive(`The repro test passes on the failing deploy ${s7(o.deploySha)}, so it does not reproduce production.`);
  const suspectRun = suspectRuns[0], deployRun = deployRuns[0], parentRun = parentRuns[0];
  for (const r of [...suspectRuns, ...deployRuns]) {
    if (!sameFailure(r, suspectRun)) return inconclusive(`The suspect ${s7(o.suspectedSha)} and ${s7(r.sha)} fail differently, so they are not the same failure.`);
  }
  const rel = failureRelevance(suspectRun, o.production, o.repro, o.pathFiles);
  if (!rel.kind) return inconclusive(`The repro test fails, but not in a way linked to the production error: ${rel.detail}.`);
  // In history order the failure must start at the suspect and stay.
  const si = o.order.indexOf(o.suspectedSha);
  if (si >= 0) {
    for (const r of repro) {
      const i = o.order.indexOf(r.sha);
      if (i < 0 || r.sha === o.suspectedSha) continue;
      if (i < si && !r.passed) return inconclusive(`The repro test already fails at ${s7(r.sha)}, before the suspect ${s7(o.suspectedSha)}.`);
      if (i > si && r.passed) return inconclusive(`The repro test passes again at ${s7(r.sha)} after failing at ${s7(o.suspectedSha)}, so the failure is not monotonic.`);
    }
  }

  const reasons = [
    `The repro test passes on the parent ${s7(o.parentSha)}.`,
    `It fails on ${s7(o.suspectedSha)}: ${rel.detail}.`,
    o.deploySha === o.suspectedSha ? `${s7(o.suspectedSha)} is the failing deploy itself.` : `It fails the same way on the failing deploy ${s7(o.deploySha)}.`,
  ];
  if (o.merges) reasons.push('The deploy range contains merge commits, so the search order is a linearization; treat the commit as the first failing one on that order.');
  const proof = { parent: ref(parentRun), suspect: ref(suspectRun), deploy: ref(deployRun), relevance: rel.kind, relevanceDetail: rel.detail };
  const confirmed: Outcome = {
    ...base, status: 'cause_confirmed', confirmedSha: o.suspectedSha, causeConfidence: o.merges ? 'medium' : 'high',
    headline: `${s7(o.suspectedSha)} caused it. No fix has been verified.`, reasons, proof,
  };
  if (!o.fixAttempted) return o.fixNote ? { ...confirmed, reasons: [...reasons, o.fixNote] } : confirmed;

  const unverified = (why: string): Outcome => ({ ...confirmed, fixReadiness: 'unverified', reasons: [...reasons, why] });
  if (!o.fix) return unverified(o.fixNote ?? 'No candidate fix passed the repro test and the full suite.');
  const one = (role: RunRole) => o.runs.filter((r) => r.role === role).at(-1);
  const cRepro = one('clean_repro'), cSuite = one('clean_suite'), baseline = one('baseline_suite');
  if (!o.fix.treeHash) return unverified('The patch was not re-checked on a clean checkout.');
  if (!cRepro || !cSuite || !baseline) return unverified('A clean-checkout verification run is missing.');
  for (const r of [cRepro, cSuite]) {
    const problem = isBrokenTest(r);
    if (problem) return unverified(`On a clean checkout, "${r.label}" is unusable: ${problem}.`);
  }
  if (baseline.spawnError || baseline.timedOut) return unverified('The baseline suite on the failing deploy did not finish, so test coverage cannot be compared.');
  if (!cRepro.passed) return unverified(`With the exported patch on a clean checkout of ${s7(o.deploySha)}, the repro test still fails.`);
  if (!cSuite.passed) return unverified(`With the exported patch on a clean checkout of ${s7(o.deploySha)}, the existing suite fails.`);
  const baselineTests = countTests(baseline.output) ?? 0, suiteTests = countTests(cSuite.output) ?? 0;
  const after = new Set(passedTests(cSuite.output));
  const lost = passedTests(baseline.output).filter((t) => !after.has(t));
  if (lost.length) return unverified(`Tests that passed before the patch did not pass after it: ${lost.slice(0, 3).join('; ')}.`);
  if (suiteTests < baselineTests) return unverified(`The suite ran ${suiteTests} tests with the patch but ${baselineTests} without it.`);
  return {
    ...confirmed, status: 'verified_fix', fixReadiness: 'verified',
    headline: `${s7(o.suspectedSha)} caused it. A fix passes the repro test and the full suite on a clean checkout.`,
    reasons: [...reasons, `On a clean checkout of ${s7(o.deploySha)} with the exported patch, the repro test passes and the suite passes ${suiteTests} tests (${baselineTests} before the patch, all still passing).`],
    fixCheck: { repro: ref(cRepro), suite: ref(cSuite), baseline: ref(baseline), baselineTests, suiteTests, treeHash: o.fix.treeHash },
  };
}

// ── evidence text from recorded runs ────────────────────────────────────────

/**
 * Why a commit other than the confirmed one is not the cause, stated only from what was run.
 * Never claims a result for a revision that was not run.
 */
export function clearedBecause(sha: string, confirmedSha: string, parentSha: string | undefined, order: string[], runs: TestRun[]): string {
  const c = s7(sha), s = s7(confirmedSha);
  const mine = runs.filter((r) => isReproRun(r) && r.sha === sha && !isBrokenTest(r));
  const ci = order.indexOf(sha), si = order.indexOf(confirmedSha);
  const before = ci >= 0 && si >= 0 && ci < si;
  if (mine.length && mine.every((r) => r.passed)) return `The repro test passes at ${c}, so the failure is not there yet`;
  if (mine.length && !before) return `The repro test fails at ${c} too, but it already fails at its ancestor ${s}, so ${c} did not introduce the failure`;
  if (before) return `Not run on its own. ${c} is included in ${s7(parentSha)}, the parent of ${s}, where the repro test passes`;
  return `Not run on its own. ${c} comes after ${s}, where the repro test already fails, so it did not introduce the failure`;
}

// ── reports saved before the outcome model ──────────────────────────────────

const LEGACY_ROLE: [RegExp, RunRole][] = [
  [/^repro on suspect$/, 'suspect'], [/^repro on parent$/, 'parent'], [/^repro on failing deploy$/, 'deploy'],
  [/^repro on last healthy deploy$/, 'last_healthy'], [/\(bisect\)$|^bisect /, 'bisect'],
];

/**
 * Old reports stored a "guilty" commit and a verified flag decided inline. Rebuild their outcome from
 * the recorded runs through the same gate. Their fixes were only checked in the worktree that wrote
 * them, so at most they reach cause_confirmed.
 */
export function legacyOutcome(r: Report, events: InvestigationEvent[]): Outcome {
  const sig = events.find((e): e is Extract<InvestigationEvent, { type: 'signatures' }> => e.type === 'signatures')?.items[0];
  const runs: TestRun[] = events.flatMap((e) => (e.type === 'test_run' ? [e.run] : [])).flatMap((run) => {
    const role = LEGACY_ROLE.find(([re]) => re.test(run.label))?.[1];
    return role ? [{ ...run, role }] : [];
  });
  const suspectedSha = r.guiltySha ?? r.suspectSha;
  const legacyFix = (r.fix as { verified?: boolean } | undefined)?.verified;
  // The oldest reports did not store these; both are recoverable from what they did record.
  const deploySha = r.deploySha ?? r.timeline?.filter((t) => t.kind === 'deploy').at(-1)?.ref ?? '';
  const parentSha = r.parentSha ?? runs.find((x) => x.role === 'parent')?.sha;
  const o = decideOutcome({
    deploySha, suspectedSha, parentSha, order: [], merges: false,
    production: sig ? { name: sig.name, code: sig.code, message: sig.message, stackFiles: sig.stackFiles } : { name: '?', message: '', stackFiles: [] },
    pathFiles: sig?.stackFiles ?? [],
    repro: r.reproTest ? { path: r.reproTest.path, code: r.reproTest.code } : undefined,
    reproNote: r.reproTest ? undefined : 'Not reproduced.',
    runs, fixAttempted: Boolean(legacyFix),
    fix: legacyFix ? {} : undefined,
  });
  const note = legacyFix ? ['Saved before clean-checkout verification: its fix passed only in the checkout where it was written.'] : [];
  return { ...o, legacy: true, reasons: [...o.reasons.filter((x) => !/re-checked on a clean checkout/.test(x)), ...note] };
}

/**
 * Reports saved before this change could state a pass that never happened ("repro test passes with
 * X applied"). On load, such a sentence is replaced by one built from the recorded runs, and says so.
 */
export function correctLegacyEvidence(h: Hypothesis, r: Report, events: InvestigationEvent[]): Hypothesis {
  const confirmed = r.outcome?.confirmedSha;
  if (!confirmed || !h.suspectSha || !h.evidence.some((e) => /^Bisect: repro test passes with/.test(e.summary))) return h;
  const runs = events.flatMap((e) => (e.type === 'test_run' ? [e.run] : [])).flatMap((run) => {
    const role = LEGACY_ROLE.find(([re]) => re.test(run.label))?.[1];
    return role ? [{ ...run, role }] : [];
  });
  const order = (r.timeline ?? []).filter((t) => t.kind === 'commit' && t.ref).map((t) => t.ref!);
  return {
    ...h,
    evidence: h.evidence.map((e) => (/^Bisect: repro test passes with/.test(e.summary)
      ? { ...e, summary: `${clearedBecause(h.suspectSha!, confirmed, r.outcome.parentSha, order, runs)} (corrected on load: the saved text claimed a pass that was never recorded)` }
      : e)),
  };
}

/** Saved events with legacy evidence corrected; everything else as recorded. */
export function normalizeEvents(events: InvestigationEvent[], r: Report | undefined): InvestigationEvent[] {
  if (!r?.outcome?.legacy) return events;
  return events.map((e) => {
    if (e.type === 'hypothesis') return { ...e, item: correctLegacyEvidence(e.item, r, events) };
    if (e.type === 'hypotheses') return { ...e, items: e.items.map((h) => correctLegacyEvidence(h, r, events)) };
    if (e.type === 'report') return { ...e, report: { ...e.report, hypotheses: e.report.hypotheses.map((h) => correctLegacyEvidence(h, r, events)) } };
    return e;
  });
}

/** Bring a saved report up to the current shape without rewriting what it recorded. */
export function normalizeReport(r: Report, events: InvestigationEvent[]): Report {
  if (r.outcome) return r;
  return {
    ...r,
    outcome: legacyOutcome(r, events),
    suspectSha: r.suspectSha ?? r.guiltySha,
    suspectSubject: r.suspectSubject ?? r.guiltySubject,
    suspectAuthor: r.suspectAuthor ?? r.guiltyAuthor,
  };
}

export const OUTCOME_LABEL: Record<Outcome['status'], string> = {
  verified_fix: 'Fix verified',
  cause_confirmed: 'Cause confirmed',
  correlated: 'Likely cause, not proven',
  inconclusive: 'Inconclusive',
};
