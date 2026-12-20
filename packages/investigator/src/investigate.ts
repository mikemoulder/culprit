import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { archiveRevision } from './archive.js';
import { bisect } from './bisect.js';
import { Llm, extractCode, hedged } from './llm.js';
import { CLAIM, CONDITION_KINDS, claimTitle } from './claims.js';
import { stackFunctions, whyCiMissed } from './ci.js';
import { applyEdits, checkFixPaths, fixAllowlist, isProductionSource, parseEdits } from './patch.js';
import { OUTCOME_LABEL, clearedBecause, countTests, decideOutcome, failureRelevance, isBrokenTest, messageCore, passedTests, type ProductionError } from './proof.js';
import { Sandbox, errorDetail, summarizeRun } from './sandbox.js';
import { importChain, importReach, isDocFile, pathGap, workspaceNames, type StackPath } from './codepath.js';
import { plural } from './terminal.js';
import { isTestPath } from './patch.js';
import { commitsBetween, fileAt, git, groupErrors, parentOf, readDeploys, readLogs, releaseStats } from './sources.js';
import type { Alert, Commit, Deploy, Emit, ErrorSignature, Evidence, Hypothesis, HypothesisKind, LogEvent, Outcome, Report, RunRole, TestRun, TimelineItem } from './types.js';

export interface InvestigateOptions {
  /** Where sandboxes live. Defaults to <repo>/../.culprit-work/<alert id>. */
  workDir?: string;
  maxReproAttempts?: number;
  maxFixAttempts?: number;
  keepSandboxes?: boolean;
  /** Model client; tests pass a fake. */
  llm?: LlmClient;
  /** Per-run timeout for a single test file, in ms. */
  testTimeoutMs?: number;
  /** Bare repo where each incident's deploy revision is kept, safe from resets of the checkout. */
  archiveDir?: string;
  /** Override every hedge delay (tests use 0 to start both lanes at once). */
  hedgeMs?: number;
  /** An installed node_modules folder to link into every checkout (dependencies are not in git). */
  dependencies?: string;
  /** Read .env from the working folder and two levels up, as the board does. Default true. */
  readDotEnv?: boolean;
}

export type LlmClient = Pick<Llm, 'chat' | 'json' | 'calls'>;

/** When to start a parallel second attempt, per step (normal latency is well under these). */
const HEDGE_MS = { hypotheses: 9_000, repro: 15_000, fix: 15_000 };

const SOURCE_FILE = /\.([cm]?[jt]sx?|json)$/;
// Config by name (config.*, settings.*), anything under a config/ folder, and .env files.
const CONFIG_FILE = /(^|\/)(config|settings)[^/]*\.([cm]?[jt]s|json5?|ya?ml|toml|ini)$|(^|\/)config\/[^/]+\.([cm]?[jt]s|json5?|ya?ml|toml|ini)$|(^|\/)\.env(\.|$)/;
const DEP_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;

export async function investigate(alert: Alert, rawEmit: Emit, opts: InvestigateOptions = {}): Promise<Report> {
  const started = performance.now();
  // Events are snapshots: later mutation of hypotheses must not rewrite what a replay shows.
  const emit: Emit = (e) => rawEmit(structuredClone(e));
  const llm = opts.llm ?? new Llm(emit, undefined, opts.readDotEnv ?? true);
  const repo = alert.repo;
  const sandbox = new Sandbox(repo, opts.workDir ?? join(repo, '..', '.culprit-work', alert.id), { timeoutMs: opts.testTimeoutMs, suiteCommand: alert.testCommand, dependencies: opts.dependencies });
  const proofRuns: TestRun[] = [];
  const record = (run: TestRun) => { proofRuns.push(run); emit({ type: 'test_run', run }); return run; };
  const runRepro = (sha: string, role: RunRole, label: string, test: { path: string; code: string }) =>
    sandbox.runTestFile(sandbox.checkout(sha, role), test.path, { label, sha, role, content: test.code }).then(record);
  const hedgeFor = (k: keyof typeof HEDGE_MS) => opts.hedgeMs ?? HEDGE_MS[k];
  let ctx: Context | undefined;
  // What has been established so far. A late failure keeps all of it.
  let timeline: TimelineItem[] = [], hypotheses: Hypothesis[] = [];
  let outcome: Outcome | undefined, suspect: Commit | undefined, repro: Report['reproTest'], fix: Report['fix'], parentSha: string | undefined;
  /** Every alert ends in a report. When the investigation cannot continue, the report keeps what was established and says why it stopped. */
  const bail = (reason: string): Report => {
    const kept: Outcome = outcome
      ? { ...outcome, reasons: [...outcome.reasons, reason] }
      : { status: 'inconclusive', deploySha: ctx?.badDeploy.sha ?? '', suspectedSha: suspect?.sha, causeConfidence: 'low', fixReadiness: 'not_attempted', headline: 'No cause confirmed.', reasons: [reason] };
    const report: Report = {
      alertId: alert.id, rootCause: outcome ? `${outcome.headline} ${reason}` : `${alert.title}: no cause confirmed. ${reason}`, rootCauseDeterministic: true, outcome: kept,
      suspectSha: suspect?.sha, suspectSubject: suspect?.subject, suspectAuthor: suspect?.author.replace(/ <.*>/, ''), parentSha,
      service: alert.service, deploySha: ctx?.badDeploy.sha, reproTest: repro, fix, proofRuns, hypotheses, timeline,
      llmCalls: llm.calls, durationMs: Math.round(performance.now() - started),
    };
    emit({ type: 'report', report });
    return report;
  };
  const step = async <T>(name: string, fn: () => Promise<T> | T, detail?: (r: T) => string): Promise<T> => {
    emit({ type: 'step', step: name, status: 'running' });
    try {
      const r = await fn();
      emit({ type: 'step', step: name, status: 'done', detail: detail?.(r) });
      return r;
    } catch (err) {
      emit({ type: 'step', step: name, status: 'failed', detail: (err as Error).message });
      throw err;
    }
  };

  try {
    // 1. Gather ------------------------------------------------------------------
    ctx = await step('gather', () => gather(alert), (c) => `${plural(c.signatures.reduce((n, s) => n + s.count, 0), 'error')} in ${plural(c.signatures.length, 'group')}, ${plural(c.candidates.length, 'commit')} since the previous deploy ${c.lastGood?.shortSha ?? '(none)'}`);
    const c = ctx;
    if (opts.archiveDir) {
      const err = archiveRevision(repo, opts.archiveDir, alert.id, c.badDeploy.sha);
      if (err) console.warn(`[${alert.id}] could not archive ${c.badDeploy.shortSha}: ${err}`);
    }
    emit({ type: 'signatures', items: c.signatures });
    const sig = c.signatures[0];
    if (!sig) {
      emit({ type: 'step', step: 'report', status: 'done', detail: 'no server errors to investigate' });
      return bail(`No server errors were found in the logs for this alert (${alert.signal.route}, release ${alert.release}), so there is nothing to reproduce. Check that the log source covers the alert window.`);
    }
    const production = { name: sig.name, code: sig.code, message: sig.message, stackFiles: sig.stackFiles };

    // 2. Timeline ----------------------------------------------------------------
    timeline = await step('timeline', () => buildTimeline(alert, c), (t) => `${t.length} events`);
    emit({ type: 'timeline', items: timeline });

    // 3. Hypotheses: proposed by the model, checked against the evidence ---------
    const proposed = await step('hypotheses', () => proposeHypotheses(llm, alert, c, sig, hedgeFor('hypotheses')),
      (h) => (h.modelError ? `model unavailable (${h.modelError}); ${h.items.length} hypotheses from the deploy and baseline checks` : `${h.items.length} hypotheses`));
    hypotheses = proposed.items;
    emit({ type: 'hypotheses', items: hypotheses });
    await step('check', async () => {
      await Promise.all(hypotheses.map(async (h) => {
        checkHypothesis(h, c, sig);
        emit({ type: 'hypothesis', item: h });
      }));
    }, () => {
      const alive = hypotheses.filter((h) => h.status !== 'eliminated');
      return `${hypotheses.length - alive.length} eliminated, ${alive.length} remaining`;
    });

    // 4. Pick the suspect commit(s) -----------------------------------------------
    const codeSuspects = hypotheses
      .filter((h) => h.kind === 'code_change' && h.status === 'supported' && h.suspectSha)
      .sort((a, b) => score(b) - score(a));
    const suspectCommits = codeSuspects.map((h) => c.candidates.find((c) => c.sha === h.suspectSha)!).filter(Boolean);
    const merges = hasMerges(repo, c.lastGood?.sha, c.badDeploy.sha);
    const maxRepro = opts.maxReproAttempts ?? 3;

    suspect = suspectCommits[0];
    let reproNote: string | undefined;
    let bisectNote: string | undefined;
    if (suspectCommits.length === 1) {
      // 5. Reproduce: a test that fails on the suspect and passes on its parent ----
      const only = suspectCommits[0];
      const parent = parentOf(repo, only.sha);
      if (!parent) reproNote = `${only.shortSha} has no parent commit to compare against.`;
      else {
        const r = await step('reproduce', () => reproduce(llm, sandbox, repo, { bad: only.sha, good: parent, commits: [only], badRole: 'suspect', goodRole: 'parent', badLabel: 'repro on suspect', goodLabel: 'repro on parent' }, sig, production, emit, record, maxRepro, hedgeFor('repro')),
          (r) => (r.test ? `repro test fails on ${only.shortSha}, passes on parent` : r.note));
        repro = r.test;
        if (!repro) reproNote = r.note;
        else {
          // Run the accepted pair again in fresh checkouts, so a flaky test is caught here too.
          const test = repro;
          await Promise.all([
            runRepro(only.sha, 'suspect', 'repro on suspect (rerun)', test),
            runRepro(parent, 'parent', 'repro on parent (rerun)', test),
            // The deploy may carry later commits on top of the suspect: it must still fail the same way.
            ...(c.badDeploy.sha !== only.sha ? [runRepro(c.badDeploy.sha, 'deploy', 'repro on failing deploy', test)] : []),
          ]);
        }
      }
      emit({ type: 'step', step: 'bisect', status: 'skipped', detail: 'one suspect commit: nothing to bisect' });
    } else if (suspectCommits.length > 1) {
      // 5. Several commits fit the evidence. Reproduce across the whole deploy, then bisect.
      const good = parentOf(repo, c.candidates[0].sha) ?? c.lastGood?.sha;
      if (!good) reproNote = 'No healthy commit before the deploy to compare against.';
      else {
        const r = await step('reproduce', () => reproduce(llm, sandbox, repo, { bad: c.badDeploy.sha, good, commits: suspectCommits, badRole: 'deploy', goodRole: 'last_healthy', badLabel: 'repro on failing deploy', goodLabel: 'repro on last healthy deploy' }, sig, production, emit, record, maxRepro, hedgeFor('repro')),
          (r) => (r.test ? `repro test fails on deploy ${c.badDeploy.shortSha}, passes on ${good.slice(0, 7)}` : r.note));
        repro = r.test;
        if (!repro) reproNote = r.note;
        else {
          const test = repro;
          const b = await step('bisect', () => bisect(c.candidates, (c) => runRepro(c.sha, 'bisect', `repro on ${c.shortSha} (bisect)`, test)),
            (r) => r.status === 'found'
              ? `First failing commit is ${r.first!.shortSha}: ${c.candidates.length} commits, ${r.steps} test ${r.steps === 1 ? 'run' : 'runs'}${merges ? ' (history has merges)' : ''}`
              : r.reason!);
          if (b.status === 'found') {
            suspect = b.first!;
            // The proof pair for the first failing commit itself, run fresh.
            const parent = parentOf(repo, suspect.sha);
            await Promise.all([
              runRepro(suspect.sha, 'suspect', 'repro on suspect', test),
              parent ? runRepro(parent, 'parent', 'repro on parent', test) : Promise.resolve(),
            ]);
          } else bisectNote = b.reason;
        }
      }
    } else {
      emit({ type: 'step', step: 'reproduce', status: 'skipped', detail: 'no code change is supported by the evidence' });
      emit({ type: 'step', step: 'bisect', status: 'skipped', detail: 'no suspects' });
    }

    // 6. The proof gate decides; nothing below may claim more than it allows. ------
    parentSha = suspect ? parentOf(repo, suspect.sha) ?? undefined : undefined;
    const pathFiles = sig.stackFiles;
    const observed = {
      caveats: c.releaseNote ? [c.releaseNote] : undefined,
      notes: c.rangeNote ? [c.rangeNote] : undefined,
      context: explainWithoutCause(hypotheses, c, sig, suspectCommits.length === 0),
      deploySha: c.badDeploy.sha, suspectedSha: suspect?.sha, parentSha, order: c.candidates.map((c) => c.sha), merges,
      production, pathFiles, repro, reproNote, bisectNote, runs: proofRuns, fixAttempted: false,
    };
    outcome = decideOutcome(observed);
    if (repro) emit({ type: 'artifact', name: 'repro_test', content: repro.code });
    applyOutcome(hypotheses, outcome, c, proofRuns, repro, emit);

    // 7. Fix: only for a confirmed cause; verified again on a clean checkout ---------
    if (outcome.status === 'cause_confirmed' && suspect && repro) {
      const guilty = suspect, test = repro;
      emit({ type: 'step', step: 'fix', status: 'running' });
      let result: FixResult;
      try {
        result = await proposeFix(llm, sandbox, repo, c.badDeploy.sha, guilty, test, sig, emit, record, opts.maxFixAttempts ?? 3, hedgeFor('fix'));
      } catch (err) {
        result = { note: `Fix generation failed: ${(err as Error).message.split('\n')[0]}` };
      }
      fix = result.fix;
      outcome = decideOutcome({ ...observed, runs: proofRuns, fixAttempted: true, fix: fix ? { treeHash: fix.treeHash } : undefined, fixNote: result.note || undefined });
      emit({ type: 'step', step: 'fix', status: 'done', detail: outcome.fixReadiness === 'verified' ? 'fix verified on a clean checkout: repro test and full suite pass' : outcome.reasons.at(-1) });
      if (outcome.fixReadiness === 'verified' && fix) emit({ type: 'artifact', name: 'fix_diff', content: fix.diff });
    } else {
      emit({ type: 'step', step: 'fix', status: 'skipped', detail: 'no confirmed cause to fix' });
    }

    // Why CI missed it: quoted from the existing tests at the failing deploy, only for a proven cause.
    let ciGap: Report['ciGap'];
    if (outcome.confirmedSha) {
      const guilty = c.candidates.find((x) => x.sha === outcome!.confirmedSha);
      const base = proofRuns.find((r) => r.role === 'baseline_suite');
      ciGap = whyCiMissed((p) => fileAt(repo, c.badDeploy.sha, p), existingTests(repo, c.badDeploy.sha), (guilty?.files ?? []).filter((f) => isProductionSource(f)), sig.stackFiles, stackFunctions(sig.sampleStack), base ? { passed: base.passed, tests: countTests(base.output) } : undefined);
    }

    // 8. Report: the facts first; the model only phrases them ---------------------
    let deterministic = false;
    const final = outcome;
    const rootCause = await step('report', async () => {
      try {
        const text = await summarize(llm, alert, sig, final, suspect, fix, hypotheses);
        if (text.trim()) return text;
        throw new Error('empty summary');
      } catch {
        deterministic = true;
        return factualSummary(alert, sig, final, suspect, fix);
      }
    }, () => (deterministic ? 'model unavailable: summary written from the recorded facts' : 'report ready'));
    const report: Report = {
      alertId: alert.id,
      rootCause,
      rootCauseDeterministic: deterministic || undefined,
      outcome,
      suspectSha: suspect?.sha,
      suspectSubject: suspect?.subject,
      suspectAuthor: suspect?.author.replace(/ <.*>/, ''),
      parentSha,
      service: alert.service,
      deploySha: c.badDeploy.sha,
      reproTest: repro,
      fix,
      ciGap,
      proofRuns,
      hypotheses,
      timeline,
      llmCalls: llm.calls,
      durationMs: Math.round(performance.now() - started),
    };
    emit({ type: 'report', report });
    return report;
  } catch (err) {
    console.error(`[${alert.id}] investigation stopped:`, err);
    return bail(`The investigation stopped after this point: ${(err as Error).message.split('\n')[0]}`);
  } finally {
    if (!opts.keepSandboxes) sandbox.cleanup();
  }
}

const KIND_NAME: Record<HypothesisKind, string> = {
  code_change: 'a code change', input_data: 'particular request input', config_change: 'a configuration change', dependency_change: 'a dependency change', traffic_or_data: 'traffic or input data', infrastructure: 'a failing dependency or infrastructure',
};

/**
 * For a case without a confirmed commit: what was ruled out and why, the explanation the evidence
 * favours (only when no code change is left standing), what could not be judged, and what to check next.
 */
function explainWithoutCause(hypotheses: Hypothesis[], ctx: Context, sig: ErrorSignature, noCodeSuspect: boolean): NonNullable<Parameters<typeof decideOutcome>[0]['context']> {
  const reasons: string[] = [];
  for (const h of hypotheses.filter((x) => x.kind === 'code_change' && x.status === 'eliminated')) {
    const why = h.evidence.find((e) => !e.supports && !e.unknown);
    reasons.push(`${h.suspectSha?.slice(0, 7)} ruled out: ${why?.summary ?? 'the evidence does not support it'}.`);
  }
  const lead = noCodeSuspect ? hypotheses.filter((x) => x.kind !== 'code_change' && !CONDITION_KINDS.has(x.kind) && x.status === 'supported').sort((a, b) => score(b) - score(a))[0] : undefined;
  const leadEvidence = lead?.evidence.filter((e) => e.supports && !e.unknown).map((e) => e.summary) ?? [];
  if (lead) reasons.push(`The evidence favours ${KIND_NAME[lead.kind]}: ${leadEvidence.join('; ')}.`);
  else if (noCodeSuspect) reasons.push('No other explanation is supported by the evidence either.');
  const unknown = hypotheses.filter((x) => x.status === 'unknown');
  if (unknown.length) reasons.push(`Not enough evidence to judge: ${unknown.map((x) => x.title.toLowerCase()).join('; ')}.`);

  const prev = ctx.lastGood?.shortSha, d7 = ctx.badDeploy.shortSha;
  const before = prev ? sig.releases[prev] ?? 0 : 0;
  const next: string[] = [];
  if (lead?.kind === 'infrastructure') {
    const failed = ctx.upstream.filter(upFailed);
    const services = [...new Set(failed.map((l) => l.upstream!.service))];
    if (services.length) next.push(`Check the status of ${services.join(', ')}: the provider's status page and your dependency dashboards.`);
    if (failed[0] && failed[0].ts < ctx.badDeploy.ts) next.push(`Compare ${services.join(', ')} error rate and latency around ${failed[0].ts.slice(11, 19)}, when the failures began, ${secs(failed[0].ts, ctx.badDeploy.ts)}s before the deploy.`);
    next.push('Consider retries with backoff or a circuit breaker on that call path, so an outage degrades instead of failing checkouts.');
  } else if (lead?.kind === 'traffic_or_data') next.push('Inspect the failing requests for an input shape the code does not handle, and compare client versions before and after the alert.');
  else if (lead?.kind === 'config_change') next.push('Diff the runtime configuration of the two releases, including environment variables kept outside the repo.');
  else if (lead?.kind === 'dependency_change') next.push('Compare resolved dependency versions between the two releases.');
  if (noCodeSuspect && before) next.push(`Rolling back ${d7} is unlikely to help: the same error was already happening on ${prev}.${lead ? '' : ' Investigate the deploy before it.'}`);
  if (!lead && noCodeSuspect) next.push('Add the missing signals (dependency calls, deploy records, a longer log window) and run Culprit again.');
  const gap = pathGap({ files: sig.stackFiles, ...stackPathOf(sig) });
  if (gap && hypotheses.some((h) => h.evidence.some((e) => e.unknown && e.summary.includes('is on the failing code path is unknown')))) {
    next.unshift(`Map the failing code path: ${gap}. Log full stack traces with the deployed file paths (ending in the repository's own paths), or run from source or with source maps (node --enable-source-maps) when the service runs built output.`);
  }
  return { reasons, leading: lead ? { kind: lead.kind, title: lead.title, evidence: leadEvidence } : undefined, nextChecks: next.length ? next : undefined };
}

/** Hypothesis statuses follow the outcome: "confirmed" only through the gate, eliminations only from recorded runs. */
function applyOutcome(hypotheses: Hypothesis[], outcome: Outcome, ctx: Context, runs: TestRun[], repro: Report['reproTest'], emit: Emit) {
  const confirmed = outcome.confirmedSha;
  if (!confirmed || !outcome.proof) return;
  const c7 = confirmed.slice(0, 7);
  const order = ctx.candidates.map((c) => c.sha);
  for (const h of hypotheses) {
    if (h.kind !== 'code_change' || !h.suspectSha) continue;
    if (h.suspectSha === confirmed) {
      h.status = 'confirmed';
      h.evidence.push({ kind: 'test', summary: `Repro test passes on the parent ${outcome.proof.parent.sha.slice(0, 7)} and fails on ${c7}: ${outcome.proof.relevanceDetail}`, ref: repro?.path, supports: true });
    } else {
      h.status = 'eliminated';
      h.evidence.push({ kind: 'test', summary: clearedBecause(h.suspectSha, confirmed, outcome.parentSha, order, runs), ref: h.suspectSha, supports: false });
    }
    emit({ type: 'hypothesis', item: h });
  }
  // A config file inside the confirmed commit is a fact about that commit; only the commit is confirmed.
  const guilty = ctx.candidates.find((c) => c.sha === confirmed);
  const cfgHyp = hypotheses.find((h) => h.kind === 'config_change');
  if (guilty && cfgHyp && guilty.files.some((f) => CONFIG_FILE.test(f))) {
    cfgHyp.evidence.push({ kind: 'diff', summary: `The changed config file is part of the confirmed commit ${c7} (${guilty.files.filter((f) => CONFIG_FILE.test(f)).join(', ')})`, ref: confirmed, supports: true });
    emit({ type: 'hypothesis', item: cfgHyp });
  }
}

function hasMerges(repo: string, from: string | undefined, to: string): boolean {
  try { return git(repo, ['rev-list', '--merges', from ? `${from}..${to}` : to]).trim().length > 0; } catch { return false; }
}

// ---------------------------------------------------------------------------------

export interface Context {
  repo: string;
  signatures: ErrorSignature[];
  deploys: Deploy[];
  badDeploy: Deploy;
  /** The deploy before the failing one, healthy or not. */
  lastGood?: Deploy;
  candidates: Commit[];
  stats: ReturnType<typeof releaseStats>;
  /** Calls to dependencies in the window, from the service's own logs. */
  upstream: LogEvent[];
  /** Requests on the alert's route in the window. */
  requests: LogEvent[];
  /** Set when the alert's release has no deploy record. */
  releaseNote?: string;
  /** Set when the range had to start before the previous deploy. */
  rangeNote?: string;
  /** Files tracked at the failing deploy. */
  tracked: string[];
}

/** Fewest requests a release needs before "none of these errors" means anything. */
const MIN_TRAFFIC = 5;

/**
 * Evidence scoped to the alert: logs up to the alert time and from the previous deploy on, errors on
 * the alert's route only, and the alert's own signature when the source names one. A release with
 * no deploy record is flagged, not silently replaced.
 */
export function gather(alert: Alert): Context {
  const until = alert.evidenceUntil && alert.evidenceUntil > alert.ts ? alert.evidenceUntil : alert.ts;
  const logs = readLogs(alert.logFile).filter((l) => l.ts <= until);
  const deploys = readDeploys(alert.deploysFile).filter((d) => d.ts <= alert.ts).sort((a, b) => a.ts.localeCompare(b.ts));
  const matched = [...deploys].reverse().find((d) => d.shortSha === alert.release || (alert.release.length >= 7 && d.sha.startsWith(alert.release)));
  const badDeploy = matched ?? deploys.at(-1);
  if (!badDeploy) throw new Error('No deploy records found before the alert.');
  const releaseNote = matched ? undefined : `The alert's release "${alert.release}" has no deploy record, so Culprit investigated the latest deploy ${badDeploy.shortSha} instead; the link between the two is not verified.`;
  const earlier = [...deploys].reverse().filter((d) => d.ts < badDeploy.ts && d.sha !== badDeploy.sha);
  let lastGood: Deploy | undefined = earlier[0];
  const route = alert.signal.route;
  const onRoute = (l: LogEvent) => !route || l.route === route;
  const want = alert.signature;
  const rank = (groups: ErrorSignature[]) => {
    if (!want) return groups;
    const match = (g: ErrorSignature) => (!want.name || g.name === want.name) && (!want.code || g.code === want.code) && (!want.message || messageCore(g.message) === messageCore(want.message));
    return [...groups.filter(match), ...groups.filter((g) => !match(g))];
  };
  let window = logs.filter((l) => l.ts >= (lastGood?.ts ?? ''));
  const tracked = git(alert.repo, ['ls-tree', '-r', '--name-only', badDeploy.sha]).split('\n').filter(Boolean);
  let signatures = rank(groupErrors(window.filter(onRoute), tracked));
  // The previous release may already have been failing (the regression shipped one deploy earlier).
  // Unless a failing dependency explains that, walk back to the last release that had traffic and
  // none of these errors. A release without traffic proves nothing and is never called healthy.
  let rangeNote: string | undefined;
  const top = signatures[0];
  const prev = lastGood;
  if (top && prev && (top.releases[prev.shortSha] ?? 0) > 0 && !window.some(upFailed)) {
    const same = (l: LogEvent) => onRoute(l) && (l.status ?? 500) >= 500 && l.error?.name === top.name && (l.error.code ?? '') === (top.code ?? '');
    const quiet: string[] = [];
    let found: { d: Deploy; requests: number } | undefined;
    for (const d of earlier.slice(1)) {
      const mine = logs.filter((l) => l.release === d.shortSha);
      if (mine.some(same)) continue;
      const requests = mine.filter((l) => onRoute(l) && l.status !== undefined).length;
      if (requests < MIN_TRAFFIC) { quiet.push(d.shortSha); continue; }
      found = { d, requests };
      break;
    }
    const quietNote = quiet.length ? `; ${quiet.join(', ')} had no traffic (fewer than ${MIN_TRAFFIC} requests), so ${quiet.length === 1 ? 'it' : 'they'} could not be called healthy` : '';
    if (found) {
      rangeNote = `The previous release ${prev.shortSha} already had these errors (${top.releases[prev.shortSha]}), so Culprit walked back to ${found.d.shortSha}, the last release with traffic (${found.requests} requests) and none of these errors${quietNote}.`;
      lastGood = found.d;
      window = logs.filter((l) => l.ts >= lastGood!.ts);
      signatures = rank(groupErrors(window.filter(onRoute), tracked));
    } else {
      rangeNote = `The previous release ${prev.shortSha} already had these errors, and no earlier release had traffic without them${quietNote}; the range starts at ${prev.shortSha}.`;
    }
  }
  const stats = releaseStats(logs.filter(onRoute));
  const upstream = window.filter((l) => l.upstream);
  const candidates = commitsBetween(alert.repo, lastGood?.sha, badDeploy.sha);
  const requests = window.filter((l) => onRoute(l) && l.status !== undefined);
  return { repo: alert.repo, signatures, deploys, badDeploy, lastGood, candidates, stats, upstream, requests, releaseNote, rangeNote, tracked };
}

function buildTimeline(alert: Alert, ctx: Context): TimelineItem[] {
  const items: TimelineItem[] = [];
  const sig = ctx.signatures[0];
  const reqs = (d: Deploy) => ctx.stats[d.shortSha]?.requests ?? 0;
  if (ctx.lastGood) {
    const before = sig?.releases[ctx.lastGood.shortSha] ?? 0, n = reqs(ctx.lastGood);
    items.push({ ts: ctx.lastGood.ts, kind: 'deploy', title: `Deploy ${ctx.lastGood.shortSha} (${ctx.rangeNote && !before ? 'last release with traffic and none of these errors' : 'previous release'}${before ? `, ${before} of these errors` : n ? `, ${n} requests, none of these errors` : ', no traffic recorded'})`, ref: ctx.lastGood.sha });
  }
  for (const d of ctx.deploys.filter((x) => ctx.lastGood && x.ts > ctx.lastGood.ts && x.ts < ctx.badDeploy.ts)) {
    const errs = sig?.releases[d.shortSha] ?? 0;
    items.push({ ts: d.ts, kind: 'deploy', title: `Deploy ${d.shortSha} (${errs ? `${errs} of these errors` : reqs(d) ? `${reqs(d)} requests, none of these errors` : 'no traffic recorded'})`, ref: d.sha });
  }
  for (const c of ctx.candidates) items.push({ ts: c.date, kind: 'commit', title: `${c.shortSha} ${c.subject}`, ref: c.sha, author: c.author.replace(/ <.*>/, '') });
  items.push({ ts: ctx.badDeploy.ts, kind: 'deploy', title: `Deploy ${ctx.badDeploy.shortSha}${ctx.releaseNote ? ' (latest deploy; the alert names an unknown release)' : ''}`, ref: ctx.badDeploy.sha });
  const failedUp = ctx.upstream.filter(upFailed);
  if (failedUp.length) items.push({ ts: failedUp[0].ts, kind: 'first_error', title: `First failed call to ${failedUp[0].upstream!.service}: ${upDescribe(failedUp[0])}` });
  if (sig) {
    items.push({ ts: sig.firstSeen, kind: 'first_error', title: `First ${sig.name}${sig.code ? ` (${sig.code})` : ''}: ${sig.message.slice(0, 90)}` });
    const s = ctx.stats[ctx.badDeploy.shortSha];
    if (s) items.push({ ts: sig.lastSeen, kind: 'error_spike', title: `${s.errors5xx}/${s.requests} requests failing on ${ctx.badDeploy.shortSha} (${Math.round((100 * s.errors5xx) / Math.max(s.requests, 1))}%)` });
  }
  items.push({ ts: alert.ts, kind: 'alert', title: `Alert: ${alert.title}` });
  return items.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const ancestry = new Map<string, boolean>();
/** Does the deploy at `deploySha` contain `commitSha`? */
function containsCommit(repo: string, deploySha: string, commitSha: string): boolean {
  const key = `${repo}\0${deploySha}\0${commitSha}`;
  if (!ancestry.has(key)) {
    let yes = false;
    try { execFileSync('git', ['merge-base', '--is-ancestor', commitSha, deploySha], { cwd: repo, stdio: 'ignore' }); yes = true; } catch {}
    ancestry.set(key, yes);
  }
  return ancestry.get(key)!;
}

const upFailed = (l: LogEvent) => Boolean(l.upstream?.error) || (l.upstream?.status ?? 0) >= 500;
const upDescribe = (l: LogEvent) => (l.upstream?.error ? l.upstream.error : `HTTP ${l.upstream?.status}`);
const secs = (a: string, b: string) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 1000);

const KINDS: HypothesisKind[] = ['code_change', 'config_change', 'dependency_change', 'traffic_or_data', 'input_data', 'infrastructure'];

async function proposeHypotheses(llm: LlmClient, alert: Alert, ctx: Context, sig: ErrorSignature, hedgeMs: number): Promise<{ items: Hypothesis[]; modelError?: string }> {
  const commits = ctx.candidates.map((c) => `- ${c.shortSha} "${c.subject}" by ${c.author.replace(/ <.*>/, '')}; files: ${c.files.join(', ')}`).join('\n');
  type Proposed = { hypotheses: { kind: string; title: string; rationale: string; suspectSha?: string }[] };
  let modelError: string | undefined;
  const reply = (await hedged((signal, lane) => llm.json<Proposed>({
    signal,
    purpose: lane === 1 ? 'propose hypotheses' : 'propose hypotheses (hedge)',
    maxTokens: 4000,
    system: 'You are a senior site reliability engineer triaging a production incident. Be concrete and skeptical. Reply with JSON only.',
    user: `Alert: ${alert.title} (${alert.signal.route}, error rate ${alert.signal.errorRate})
Dominant error (${sig.count} occurrences, first seen ${sig.firstSeen}): ${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}
Stack:
${sig.sampleStack.split('\n').slice(0, 8).join('\n')}

Errors by release: ${JSON.stringify(sig.releases)}
Request stats by release: ${JSON.stringify(ctx.stats)}
Previous deploy: ${ctx.lastGood?.shortSha ?? 'unknown'}; failing deploy: ${ctx.badDeploy.shortSha}
Commits between them:
${commits || '(none)'}

List 3 to 5 competing hypotheses for the root cause, most likely first. Include at least one that is NOT a code change.
Kinds: code_change (a commit above), config_change (a config file in the repo), dependency_change (a manifest or lockfile), traffic_or_data (request volume), input_data (particular request contents trigger the failure), infrastructure (a dependency or the platform is failing).
JSON shape: {"hypotheses":[{"kind":"code_change|config_change|dependency_change|traffic_or_data|input_data|infrastructure","title":"short","rationale":"one sentence citing the evidence","suspectSha":"short sha, only for code_change"}]}`,
  }), hedgeMs).catch((err: Error) => { modelError = err.message.split('\n')[0].slice(0, 160); return null; })) ?? { hypotheses: [] };
  const hyps: Hypothesis[] = [];
  for (const h of reply.hypotheses ?? []) {
    const kind = (KINDS.includes(h.kind as HypothesisKind) ? h.kind : 'infrastructure') as HypothesisKind;
    const commit = h.suspectSha ? ctx.candidates.find((c) => c.sha.startsWith(h.suspectSha!) || c.shortSha === h.suspectSha) : undefined;
    if (kind === 'code_change' && !commit) continue; // a code hypothesis must name a real candidate commit
    // One card per check: the title says what the check tests; the model's wording is kept, unjudged.
    const proposal = typeof h.title === 'string' && h.title.trim() ? h.title.trim().slice(0, 200) : undefined;
    const same = hyps.find((x) => x.kind === kind && (kind !== 'code_change' || x.suspectSha === commit!.sha));
    if (same) { if (proposal && !same.proposals!.includes(proposal)) same.proposals!.push(proposal); continue; }
    hyps.push({ id: `h${hyps.length + 1}`, kind, title: claimTitle(kind, commit), proposals: proposal ? [proposal] : [], rationale: h.rationale, suspectSha: commit?.sha, status: 'open', evidence: [] });
  }
  // Never let the model's list hide a candidate: every commit in range gets a hypothesis.
  for (const c of ctx.candidates) {
    if (!hyps.some((h) => h.suspectSha === c.sha)) {
      hyps.push({ id: `h${hyps.length + 1}`, kind: 'code_change', title: claimTitle('code_change', c), proposals: [], rationale: 'Shipped in the failing deploy.', suspectSha: c.sha, status: 'open', evidence: [] });
    }
  }
  for (const k of ['config_change', 'traffic_or_data', 'input_data', 'infrastructure'] as const) {
    if (!hyps.some((h) => h.kind === k)) hyps.push({ id: `h${hyps.length + 1}`, kind: k, title: claimTitle(k), proposals: [], rationale: 'Baseline alternative to a code regression.', status: 'open', evidence: [] });
  }
  return { items: hyps, modelError };
}

/** Deterministic checks: each hypothesis is supported, ruled out, or left unknown by evidence, not by the model's opinion. */
export function checkHypothesis(h: Hypothesis, ctx: Context, sig: ErrorSignature) {
  const ev = (e: Evidence) => h.evidence.push(e);
  if (h.kind !== 'code_change') h.title = claimTitle(h.kind);
  else { const c0 = ctx.candidates.find((x) => x.sha === h.suspectSha); if (c0) h.title = claimTitle('code_change', c0); }
  const changed = ctx.candidates.flatMap((c) => c.files);
  const prev = ctx.lastGood?.shortSha;
  const good = prev ? ctx.stats[prev] : undefined;
  const bad = ctx.stats[ctx.badDeploy.shortSha];
  const before = prev ? sig.releases[prev] ?? 0 : 0;
  const deployedAt = ctx.badDeploy.ts;

  switch (h.kind) {
    case 'code_change': {
      const c = ctx.candidates.find((x) => x.sha === h.suspectSha)!;
      // Which recorded releases contain this commit, and which of them show the error.
      const shipped = ctx.deploys.filter((d) => d.ts <= ctx.badDeploy.ts && containsCommit(ctx.repo, d.sha, c.sha));
      const firstShip = shipped[0] ?? ctx.badDeploy;
      const failing = Object.keys(sig.releases).map((r) => ctx.deploys.find((d) => d.shortSha === r)).filter((d): d is Deploy => Boolean(d));
      const without = failing.filter((d) => !shipped.includes(d));
      if (before) ev({ kind: 'deploy', summary: `The same error already occurs on the previous release ${prev} (${before} times), before ${c.shortSha} shipped`, ref: ctx.lastGood!.sha, supports: false });
      else if (without.length) ev({ kind: 'deploy', summary: `The same error occurs on ${without.map((d) => `${d.shortSha} (${sig.releases[d.shortSha]} times)`).join(', ')}, which ${without.length === 1 ? 'does' : 'do'} not contain ${c.shortSha}`, ref: without[0].sha, supports: false });
      else {
        const on = failing.map((d) => d.shortSha);
        ev({ kind: 'deploy', summary: onlyOnReleases(on.length ? on : [ctx.badDeploy.shortSha], firstShip.sha === c.sha ? undefined : { sha: c.shortSha, firstShipped: firstShip.shortSha }, prev), ref: firstShip.sha, supports: true });
      }
      if (sig.firstSeen < firstShip.ts) ev({ kind: 'log', summary: `The first ${sig.name} is at ${sig.firstSeen.slice(11, 19)}, ${secs(sig.firstSeen, firstShip.ts)}s before ${c.shortSha} first shipped (in ${firstShip.shortSha})`, supports: false });
      onPathEvidence(c, ctx, sig).forEach(ev);
      break;
    }
    case 'config_change': {
      const cfg = changed.filter((f) => CONFIG_FILE.test(f));
      ev(cfg.length
        ? { kind: 'diff', summary: `Config files changed in the failing deploy: ${cfg.join(', ')}`, supports: true }
        : { kind: 'diff', summary: `No config or environment files changed between ${prev ?? 'the last deploy'} and ${ctx.badDeploy.shortSha} (runtime settings outside the repo are not visible to Culprit)`, supports: false });
      break;
    }
    case 'dependency_change': {
      const deps = changed.filter((f) => DEP_FILE.test(f));
      ev(deps.length
        ? { kind: 'diff', summary: `Dependency manifests changed: ${deps.join(', ')}`, supports: true }
        : { kind: 'diff', summary: 'No dependency manifest or lockfile changed', supports: false });
      break;
    }
    case 'traffic_or_data': {
      if (good?.requests && bad?.requests) {
        const rate = (s: typeof good) => s.requests / Math.max(1, (Date.parse(s.last) - Date.parse(s.first)) / 1000);
        const ratio = rate(bad) / Math.max(rate(good), 0.001);
        const similar = ratio < 2;
        ev({ kind: 'stat', summary: `Request rate ${rate(bad).toFixed(1)}/s on ${ctx.badDeploy.shortSha} vs ${rate(good).toFixed(1)}/s on ${prev} (${similar ? 'similar' : `${ratio.toFixed(1)}x higher`}); request shapes are not compared`, supports: !similar });
      } else {
        ev({ kind: 'stat', summary: `No baseline traffic on ${prev ?? 'an earlier release'} to compare against`, supports: false, unknown: true });
      }
      break;
    }
    case 'input_data': {
      const reqs = ctx.requests.filter((l) => l.release === ctx.badDeploy.shortSha);
      const withInput = reqs.filter((l) => l.input && typeof l.input === 'object');
      const failing = withInput.filter((l) => l.error && l.error.name === sig.name && (l.error.code ?? '') === (sig.code ?? ''));
      const ok = withInput.filter((l) => (l.status ?? 0) < 400);
      if (!withInput.length) { ev({ kind: 'log', summary: 'The logs carry no request input, so the failing requests could not be compared with the others', supports: false, unknown: true }); break; }
      if (failing.length < 3 || ok.length < 3) { ev({ kind: 'log', summary: `Too few requests with input to compare (${failing.length} failing, ${ok.length} succeeding)`, supports: false, unknown: true }); break; }
      const share = (set: LogEvent[], k: string, v: string) => set.filter((l) => l.input![k] === v).length;
      let best: { k: string; v: string; f: number; o: number } | undefined;
      for (const k of new Set(failing.flatMap((l) => Object.keys(l.input!)))) {
        for (const v of new Set(failing.map((l) => l.input![k]).filter((x): x is string => typeof x === 'string'))) {
          const f = share(failing, k, v), o = share(ok, k, v);
          if (f / failing.length >= 0.9 && o / ok.length <= 0.1 && (!best || f / failing.length - o / ok.length > best.f / failing.length - best.o / ok.length)) best = { k, v, f, o };
        }
      }
      ev(best
        ? { kind: 'log', summary: `${best.f === failing.length ? 'All' : best.f + ' of'} ${failing.length} failing requests had ${best.k} = ${best.v}; ${best.o} of ${ok.length} succeeding requests did. This says which requests trigger the failure, not why they fail`, supports: true }
        : { kind: 'log', summary: noSingleValue(failing, ok), supports: false });
      break;
    }
    case 'infrastructure': {
      const up = ctx.upstream;
      const failed = up.filter(upFailed);
      if (failed.length) {
        const byService = [...new Set(failed.map((l) => l.upstream!.service))];
        const kinds = [...new Set(failed.map(upDescribe))].join(', ');
        ev({ kind: 'log', summary: `${failed.length} of ${up.length} calls to ${byService.join(', ')} failed (${kinds}) in the window`, supports: true });
        if (failed[0].ts < deployedAt) ev({ kind: 'log', summary: `Calls to ${failed[0].upstream!.service} began failing at ${failed[0].ts.slice(11, 19)}, ${secs(failed[0].ts, deployedAt)}s before ${ctx.badDeploy.shortSha} was deployed`, supports: true });
      } else if (up.length) {
        ev({ kind: 'log', summary: `All ${up.length} calls to ${[...new Set(up.map((l) => l.upstream!.service))].join(', ')} in the window succeeded`, supports: false });
      } else if (/^(TypeError|ReferenceError|RangeError|SyntaxError|AssertionError)$/.test(sig.name) && sig.stackFiles.length) {
        ev({ kind: 'log', summary: `The errors are programming errors (${sig.name}) thrown from app code (${sig.stackFiles[0]}), and the logs show no failing dependency`, supports: false });
      } else if (/^(TypeError|ReferenceError|RangeError|SyntaxError|AssertionError)$/.test(sig.name)) {
        ev({ kind: 'log', summary: `The errors are ${sig.name}s, but the stack trace names no file in this repository and the logs carry no dependency calls, so a dependency failure can be neither confirmed nor ruled out`, supports: false, unknown: true });
      } else if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|timed? ?out|unavailable|unreachable|\b50[234]\b/i.test(`${sig.code ?? ''} ${sig.message}`)) {
        ev({ kind: 'log', summary: `The error reads like a dependency failure (${sig.code ?? sig.message.slice(0, 60)}), but the logs carry no dependency calls to confirm it`, supports: true });
      } else {
        ev({ kind: 'log', summary: 'The logs carry no dependency calls, so a dependency failure can be neither confirmed nor ruled out', supports: false, unknown: true });
      }
      break;
    }
  }
  const known = h.evidence.filter((e) => !e.unknown);
  const forCount = known.filter((e) => e.supports).length;
  const against = known.length - forCount;
  h.status = !known.length ? 'unknown' : forCount > against || (forCount > 0 && against === 0) ? 'supported' : 'eliminated';
}

/** The failing path as recorded on the signature, recomputed for cases saved before it existed. */
function stackPathOf(sig: ErrorSignature): Omit<StackPath, 'files'> {
  return sig.path ?? { frames: sig.stackFiles.length, unmapped: [], ambiguous: [], compiled: [], complete: false };
}

/**
 * Is the commit on the failing code path? Supported when it changed a file on the stack, or a file the
 * stack imports (directly or through other files, within a bound). Ruled out only when the whole path is
 * known: every app frame mapped to one source file, every import resolved, and every changed file is code
 * the import graph can see. Anything less is unknown, never evidence against.
 */
/** Marks an error as the model's, so a lane can tell it from a failure of the machine. */
function fromModel(err: Error): Error {
  if (err && typeof err === 'object') (err as Error & { fromModel?: boolean }).fromModel = true;
  return err;
}

/**
 * Wraps a hedged lane: an error that is neither the model's, nor an abort, nor the sandbox refusing a
 * model-supplied path is a failure of the machine (no room in the temp folder, a broken git). It is
 * reported through onEnv and rethrown; everything else keeps its existing handling.
 */
function envAware<T>(onEnv: (detail: string) => void, lane: (signal: AbortSignal, n: 1 | 2) => Promise<T | null>) {
  return async (signal: AbortSignal, n: 1 | 2): Promise<T | null> => {
    try {
      return await lane(signal, n);
    } catch (err) {
      const e = err as Error & { fromModel?: boolean };
      if (!signal.aborted && !e?.fromModel && !/^refusing to write/.test(e?.message ?? '')) onEnv(errorDetail(err));
      throw err;
    }
  };
}

/**
 * The sentence for an input check that found no single separating value. The check judges single
 * values only; when a small set of values of one field separates the requests, it is reported as a
 * pattern, not counted as evidence.
 */
export function noSingleValue(failing: LogEvent[], ok: LogEvent[]): string {
  const keys = [...new Set(failing.flatMap((l) => Object.keys(l.input ?? {})))];
  const base = `No single value of a logged input field (${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''}) separates the ${failing.length} failing requests from the ${ok.length} succeeding ones`;
  let best: { k: string; values: string[]; f: number; o: number } | undefined;
  for (const k of keys) {
    const values = [...new Set(failing.map((l) => l.input![k]).filter((x): x is string => typeof x === 'string'))].sort();
    if (values.length < 2 || values.length > 5) continue;
    const f = failing.filter((l) => values.includes(l.input![k] as string)).length;
    const o = ok.filter((l) => values.includes(l.input![k] as string)).length;
    if (f / failing.length >= 0.9 && o / ok.length <= 0.1 && (!best || f / failing.length - o / ok.length > best.f / failing.length - best.o / ok.length)) best = { k, values, f, o };
  }
  return best
    ? `${base}; together the values ${best.values.join(', ')} of ${best.k} do (${best.f} of ${failing.length} failing, ${best.o} of ${ok.length} succeeding), but only single values are judged`
    : base;
}

function onPathEvidence(c: Commit, ctx: Context, sig: ErrorSignature): Evidence[] {
  const out: Evidence[] = [];
  const read = (p: string) => fileAt(ctx.repo, ctx.badDeploy.sha, p);
  const docsOnly = c.files.length > 0 && c.files.every((f) => isDocFile(f) || isTestPath(f));
  const overlap = c.files.filter((f) => sig.stackFiles.includes(f));
  if (overlap.length) return [{ kind: 'diff', summary: `Changed ${overlap.join(', ')}, which ${overlap.length === 1 ? 'is' : 'are'} in the failing stack trace`, ref: c.sha, supports: true }];
  const path = stackPathOf(sig);
  const graph = sig.stackFiles.length ? importReach(read, ctx.tracked, sig.stackFiles, workspaceNames(read, ctx.tracked)) : undefined;
  const reached = graph ? c.files.filter((f) => graph.reach.has(f)) : [];
  if (reached.length) {
    // Name the import chain that was found, for the changed file closest to the stack.
    const nearest = reached.reduce((a, b) => (graph!.reach.get(b)! < graph!.reach.get(a)! ? b : a));
    out.push({ kind: 'diff', summary: `Changed ${reached.join(', ')}, which the failing code path imports (${importChain(graph!, nearest).join(' → ')})`, ref: c.sha, supports: true });
  } else {
    const gap = sig.stackFiles.length ? pathGap({ files: sig.stackFiles, ...path }) : pathGap({ files: [], ...path, complete: false });
    const runtime = c.files.filter((f) => !SOURCE_FILE.test(f) && !isDocFile(f) && !isTestPath(f));
    if (gap) out.push({ kind: 'diff', summary: `Whether ${c.files.join(', ')} is on the failing code path is unknown: ${gap}`, ref: c.sha, supports: false, unknown: true });
    else if (graph!.unresolved.length) out.push({ kind: 'diff', summary: `Whether ${c.files.join(', ')} is on the failing code path is unknown: the imports of the failing files could not all be followed (${graph!.unresolved[0]})`, ref: c.sha, supports: false, unknown: true });
    else if (runtime.length) out.push({ kind: 'diff', summary: `Whether ${runtime.join(', ')} is used on the failing code path is unknown: code can read such files at run time, which imports do not show`, ref: c.sha, supports: false, unknown: true });
    else out.push({ kind: 'diff', summary: `None of ${c.files.join(', ')} is on the failing code path or imported by it (imports followed ${graph!.depth} level${graph!.depth === 1 ? '' : 's'} from ${sig.stackFiles.slice(0, 2).join(', ')})`, ref: c.sha, supports: false });
  }
  if (docsOnly) out.push({ kind: 'diff', summary: `Changes only documentation and tests (${c.files.slice(0, 3).join(', ')})`, ref: c.sha, supports: false });
  return out;
}

const score = (h: Hypothesis) => h.evidence.filter((e) => e.supports && !e.unknown).length - h.evidence.filter((e) => !e.supports && !e.unknown).length;

// ---------------------------------------------------------------------------------

/**
 * Where a repro test goes and how it must load code: the package that holds the failing file (nearest
 * package.json), its module type, the test folder closest to the failing file, and an existing test there.
 */
export function projectLayout(repo: string, sha: string, target: string | undefined, tests: string[]) {
  const tracked = new Set(git(repo, ['ls-tree', '-r', '--name-only', sha]).split('\n'));
  let dir = target && target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
  let packageJson = 'package.json';
  for (let d = dir; ; d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '') {
    if (tracked.has(d ? `${d}/package.json` : 'package.json')) { packageJson = d ? `${d}/package.json` : 'package.json'; break; }
    if (!d) break;
  }
  const pkgDir = packageJson.includes('/') ? packageJson.slice(0, packageJson.lastIndexOf('/')) : '';
  let type: unknown;
  try { type = JSON.parse(fileAt(repo, sha, packageJson) ?? '{}').type; } catch {}
  const esm = type === 'module' || Boolean(target && /\.mjs$/.test(target));
  const inPkg = tests.filter((x) => /\.(test|spec)\.[cm]?js$/.test(x) && (!pkgDir || x.startsWith(pkgDir + '/')));
  // The existing test that shares the longest folder prefix with the failing file.
  const common = (a: string, b: string) => { const x = a.split('/'), y = b.split('/'); let i = 0; while (i < x.length - 1 && i < y.length - 1 && x[i] === y[i]) i++; return i; };
  const example = target ? [...inPkg].sort((a, b) => common(b, target) - common(a, target))[0] : inPkg[0];
  const testDir = example ? example.slice(0, example.lastIndexOf('/')) || '.' : `${pkgDir ? pkgDir + '/' : ''}test`;
  let importExample: string | undefined;
  if (target) {
    let rel = posix.relative(testDir, target);
    if (!rel.startsWith('.')) rel = `./${rel}`;
    importExample = esm ? `import { ... } from '${rel}'` : `const { ... } = require('${rel}')`;
  }
  const moduleHint = esm
    ? `This package is ES modules ("type": "module" in ${packageJson}): use import, not require.`
    : `This package is CommonJS (no "type": "module" in ${packageJson}): use require(), not import.`;
  return { packageJson, testDir, esm, example, importExample, moduleHint };
}

function existingTests(repo: string, sha: string): string[] {
  return git(repo, ['ls-tree', '-r', '--name-only', sha]).split('\n').filter((f) => !f.includes('node_modules/') && /(^|\/)(test|tests|__tests__|spec|specs)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
}

function sourceContext(repo: string, sha: string, files: string[], limit = 14_000): string {
  let out = '';
  for (const f of [...new Set(files)]) {
    const src = fileAt(repo, sha, f);
    if (src === null) continue;
    const block = `\n--- ${f} ---\n${src}\n`;
    if (out.length + block.length > limit) break;
    out += block;
  }
  return out;
}

interface ReproTarget { bad: string; good: string; commits: Commit[]; badRole: RunRole; goodRole: RunRole; badLabel: string; goodLabel: string }

async function reproduce(llm: LlmClient, sandbox: Sandbox, repo: string, t: ReproTarget, sig: ErrorSignature, production: ProductionError, emit: Emit, record: (r: TestRun) => TestRun, maxAttempts: number, hedgeMs: number): Promise<{ test?: NonNullable<Report['reproTest']>; note: string }> {
  const bad7 = t.bad.slice(0, 7), good7 = t.good.slice(0, 7);
  const tests = existingTests(repo, t.bad);
  const layout = projectLayout(repo, t.bad, sig.stackFiles[0] ?? t.commits.flatMap((c) => c.files).find((f) => isProductionSource(f)), tests);
  const testDir = layout.testDir;
  const path = `${testDir}/culprit-repro.test.js`;
  const styleExample = layout.example ? [layout.example] : tests.filter((x) => /\.test\./.test(x)).slice(0, 2);
  const changed = t.commits.flatMap((c) => c.files.filter((f) => SOURCE_FILE.test(f)));
  // Relevance is judged against the production stack only: counting files the suspect changed would be circular.
  const pathFiles = sig.stackFiles;
  const context = sourceContext(repo, t.bad, [...sig.stackFiles, ...changed, layout.packageJson]);
  const examples = sourceContext(repo, t.bad, [...tests.filter((x) => !/\.test\./.test(x)), ...styleExample], 5000);
  const budget = Math.floor(9000 / t.commits.length);
  const diffs = t.commits.map((c) => `Commit ${c.shortSha}: ${c.subject}\n${c.body}\n${c.diff.slice(0, budget)}`).join('\n\n');

  let feedback = '';
  let modelError: string | undefined, modelFailures = 0, tested = 0, envError: string | undefined;
  for (let round = 1; round <= maxAttempts; round++) {
    const prompt = buildPrompt(feedback);
    const result = await hedged(envAware((d) => { envError ??= d; }, async (signal, lane) => {
      const reply = await llm.chat({
        signal,
        purpose: `write repro test (attempt ${round}${lane === 2 ? ', hedge' : ''})`,
        maxTokens: 8000,
        temperature: lane === 1 ? 0.2 : 0.5,
        system: 'You write minimal, deterministic regression tests that reproduce production failures. You test observable behavior through the real code path, never by re-implementing the code under test.',
        user: prompt,
      }).catch((err: Error) => { if (!signal.aborted) { modelFailures++; modelError = err.message.split('\n')[0].slice(0, 160); } throw fromModel(err); });
      if (signal.aborted) return null;
      const code = extractCode(reply);
      if (!code) { feedback = '\nYour previous reply had no ```js code block.'; return null; }
      const [onBad, onGood] = await Promise.all([
        sandbox.runTestFile(sandbox.checkout(t.bad, `bad${lane}`), path, { label: t.badLabel, sha: t.bad, content: code }),
        sandbox.runTestFile(sandbox.checkout(t.good, `good${lane}`), path, { label: t.goodLabel, sha: t.good, content: code }),
      ]);
      if (signal.aborted) return null;
      tested++;
      // Attempts are shown but carry no role: only the accepted pair counts as proof.
      emit({ type: 'test_run', run: onBad });
      emit({ type: 'test_run', run: onGood });
      const broken = isBrokenTest(onBad) ?? isBrokenTest(onGood);
      if (broken) { feedback = `\nYour previous test was invalid: ${broken}.\nOutput:\n${summarizeRun(onBad, 1500)}`; return null; }
      if (onBad.passed) { feedback = `\nYour previous test PASSED on ${bad7}, so it does not reproduce the failure. Target the exact property the production error is about.`; return null; }
      if (!onGood.passed) { feedback = `\nYour previous test also FAILED on ${good7}, so it tests something else. Output there:\n${summarizeRun(onGood, 1500)}`; return null; }
      const rel = failureRelevance(onBad, production, { path, code }, pathFiles);
      if (!rel.kind) { feedback = `\nYour previous test failed on ${bad7}, but not because of the production defect: ${rel.detail}. It must fail with the production error, or with an assertion in a test that calls code on the failing stack (${pathFiles.join(', ')}).`; return null; }
      return { path, code, onBad, onGood };
    }), hedgeMs).catch(() => null);
    if (result) {
      // Roles are given only after a winner is chosen: a second lane can never add its own runs to the proof.
      record({ ...result.onBad, role: t.badRole });
      record({ ...result.onGood, role: t.goodRole });
      return { test: { path: result.path, code: result.code }, note: '' };
    }
  }
  // The machine failed before any candidate could run (e.g. no room in the temp folder): that is a failure, not an answer.
  if (!tested && envError) throw new Error(`could not run a candidate test: ${envError}`);
  if (!tested && modelError) return { note: `The model was unavailable while writing the repro test (${modelError}); no candidate test ran, so the suspect is not proven.` };
  return { note: `No valid reproducing test: ${tested} candidate ${tested === 1 ? 'test was' : 'tests were'} tested and none failed on the suspect and passed on its parent for the production reason${modelFailures ? `; the model also failed ${modelFailures} time${modelFailures === 1 ? '' : 's'} (${modelError})` : ''}.` };

  function buildPrompt(fb: string) {
    return `Production error (${sig.count}x since deploy):
${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}
${sig.sampleStack.split('\n').slice(0, 8).join('\n')}

Suspect change${t.commits.length > 1 ? 's (one or more of these caused it)' : ''}:
${diffs}

Source at ${bad7}:${context}

Existing tests, for style and helpers:${examples}

Write ONE test file at ${path} using node:test and node:assert/strict. ${layout.moduleHint} Import the code under test with paths relative to ${testDir}/${layout.importExample ? `, e.g. ${layout.importExample}` : ''}.
Requirements:
- It must FAIL on commit ${bad7} for the same reason production fails, and PASS on ${good7}.
- Exercise the real code path that failed in production. Do not stub or mock the component that raised the error.
- Use realistic inputs like the production traffic that failed (the error message and stack show what was sent). Keep it short: 1 to 3 test cases.
- Assert the property that production depends on, stated in the test name.
${fb}
Reply with one sentence describing what the test checks, then the file in a single \`\`\`js code block.`;
  }
}

function parseFiles(reply: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const m of reply.matchAll(/(?:^|\n)#{0,3}\s*FILE:\s*`?([^\s`]+)`?\s*\n```[a-z]*\n([\s\S]*?)```/g)) files[m[1]] = m[2].trimEnd() + '\n';
  return files;
}

interface FixResult { fix?: NonNullable<Report['fix']>; note: string }

/**
 * Asks for a fix limited to an allowlist of production files, runs each candidate against the repro
 * test and the full suite, then re-verifies the exact exported patch on a clean checkout of the
 * failing deploy next to a baseline suite run, and records the resulting git tree.
 */
/** Why the suite cannot judge a fix (it passes no test on the unpatched deploy), or null. */
function suiteUnusable(baseline: TestRun, head7: string): string | null {
  if (baseline.passed || passedTests(baseline.output).length > 0) return null;
  // The suite's own first error line, with the checkout's location removed.
  const line = baseline.output.split('\n').map((l) => l.replace(/^#\s*/, '').trim()).find((l) => /^\w*Error\b/.test(l));
  const why = line?.replace(/\/\S*?\/baseline-[0-9a-f]{7}\/?/g, '').slice(0, 160) ?? isBrokenTest(baseline) ?? 'it reports no passing test';
  return `The full suite (${(baseline.command ?? []).join(' ') || 'the test command'}) passes no test on ${head7} even without a fix (${why}), so no fix can be verified with it. Check the test command; it runs in a clean checkout of the repository.`;
}

async function proposeFix(llm: LlmClient, sandbox: Sandbox, repo: string, headSha: string, suspect: Commit, repro: NonNullable<Report['reproTest']>, sig: ErrorSignature, emit: Emit, record: (r: TestRun) => TestRun, maxAttempts: number, hedgeMs: number): Promise<FixResult> {
  const head7 = headSha.slice(0, 7);
  const allow = fixAllowlist(suspect.files, sig.stackFiles).filter((p) => fileAt(repo, headSha, p) !== null);
  if (!allow.length) return { note: `${suspect.shortSha} changes no application source that a fix may edit.` };
  const tracked = new Set(git(repo, ['ls-tree', '-r', '--name-only', headSha]).split('\n'));
  // The baseline: the existing suite on the unpatched deploy, to prove later that no test went missing.
  const baseline = sandbox.runSuite(sandbox.checkout(headSha, 'baseline'), { label: 'full suite on failing deploy (baseline)', sha: headSha, role: 'baseline_suite' }).then(record);
  const current = sourceContext(repo, headSha, allow);
  let feedback = '';
  let modelError: string | undefined, modelFailures = 0, ran = 0, rejected = 0, unusable = 0, envError: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = `Production error: ${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}

Guilty commit ${suspect.shortSha}: ${suspect.subject}
${suspect.diff.slice(0, 8000)}

Reproducing test (${repro.path}): currently FAILS, must PASS after your fix:
\`\`\`js
${repro.code}\`\`\`

Current source (production HEAD ${head7}):${current}

You may change only these files: ${allow.join(', ')}. You may add a new file next to them. Tests, package.json and test configuration must not change.
${feedback}
First write 1-2 sentences explaining the fix. Then, for each file you change, EITHER give its COMPLETE new content:
FILE: path/to/file
\`\`\`js
...full file...
\`\`\`
OR, for a long file (over ~150 lines), give exact search/replace edits. Each SEARCH must copy existing lines exactly and occur once in the file:
EDIT: path/to/file
<<<<<<< SEARCH
existing lines
=======
replacement lines
>>>>>>> REPLACE`;
    const result = await hedged(envAware((d) => { envError ??= d; }, async (signal, lane) => {
      const reply = await llm.chat({
        signal,
        purpose: `write fix (attempt ${attempt}${lane === 2 ? ', hedge' : ''})`,
        maxTokens: 10000,
        temperature: lane === 1 ? 0.2 : 0.5,
        system: 'You are fixing a production regression. Make the smallest correct change. Keep the intent of the original commit unless it is fundamentally wrong. Do not touch tests.',
        user: prompt,
      }).catch((err: Error) => { if (!signal.aborted) { modelFailures++; modelError = err.message.split('\n')[0].slice(0, 160); } throw fromModel(err); });
      if (signal.aborted) return null;
      const files = parseFiles(reply);
      const edits = parseEdits(reply);
      for (const [p, list] of Object.entries(edits)) {
        if (p in files) continue; // a whole file wins over edits to it
        const before = tracked.has(p) ? fileAt(repo, headSha, p) : null;
        if (before === null) { unusable++; feedback = `\nYour previous EDIT for ${p} names a file that does not exist; use FILE for new files.`; return null; }
        const applied = applyEdits(before, list);
        if ('error' in applied) { unusable++; feedback = `\nYour previous EDIT for ${p} could not be applied: ${applied.error}. Copy the SEARCH lines exactly from the current source.`; return null; }
        files[p] = applied.content;
      }
      const check = checkFixPaths(Object.keys(files), allow, (p) => tracked.has(p));
      if (check.rejected.length) {
        rejected++;
        feedback = `\nYour previous fix was rejected without running it, because it changed ${check.rejected.map((r) => `${r.path} (${r.why})`).join('; ')}. Change only: ${allow.join(', ')}.`;
        return null;
      }
      if (!check.ok.length) { unusable++; feedback = '\nYour previous reply had no complete FILE or EDIT blocks (it may have been cut off). For a long file, send EDIT blocks instead of the whole file.'; return null; }
      const dir = sandbox.checkout(headSha, `fix${attempt}-${lane}`);
      for (const p of check.ok) sandbox.write(dir, p, files[p]);
      sandbox.write(dir, repro.path, repro.code);
      const [reproRun, suiteRun] = await Promise.all([
        sandbox.runTestFile(dir, repro.path, { label: 'repro with candidate fix', sha: headSha, patched: true }),
        sandbox.runSuite(dir, { label: 'full suite with candidate fix', sha: headSha, patched: true }),
      ]);
      if (signal.aborted) return null;
      ran++;
      emit({ type: 'test_run', run: reproRun });
      emit({ type: 'test_run', run: suiteRun });
      if (reproRun.passed && suiteRun.passed) {
        const diff = sandbox.exportPatch(dir, check.ok);
        const summary = reply.split(/(?:^|\n)#{0,3}\s*(?:FILE|EDIT):/)[0].trim().split('\n').filter(Boolean).slice(0, 3).join(' ');
        return { diff, summary, files: check.ok };
      }
      feedback = `\nYour previous fix did not pass.${!reproRun.passed ? `\nRepro test output:\n${summarizeRun(reproRun, 1500)}` : ''}${!suiteRun.passed ? `\nExisting suite output:\n${summarizeRun(suiteRun, 1500)}` : ''}`;
      return null;
    }), hedgeMs).catch(() => null);
    if (!result) {
      // A suite that passes nothing even without a fix can never verify one: say so instead of blaming the candidates.
      const unusableSuite = suiteUnusable(await baseline, head7);
      if (unusableSuite) return { note: unusableSuite };
      continue;
    }

    // Independent check: the exported patch alone, plus the repro test, on a fresh checkout.
    const clean = sandbox.checkout(headSha, `clean${attempt}`);
    try {
      sandbox.applyPatch(clean, result.diff);
    } catch (err) {
      await baseline;
      return { fix: result, note: `The exported patch does not apply to a clean checkout of ${head7}: ${(err as Error).message.split('\n')[0]}` };
    }
    sandbox.write(clean, repro.path, repro.code);
    const treeHash = sandbox.treeHash(clean, [repro.path]);
    await Promise.all([
      sandbox.runTestFile(clean, repro.path, { label: 'repro with fix', sha: headSha, role: 'clean_repro', patched: true }).then(record),
      sandbox.runSuite(clean, { label: 'full suite with fix', sha: headSha, role: 'clean_suite', patched: true }).then(record),
      baseline,
    ]);
    return { fix: { ...result, treeHash }, note: '' };
  }
  await baseline;
  if (!ran && envError) throw new Error(`could not run a candidate fix: ${envError}`);
  const unusableSuite = suiteUnusable(await baseline, head7);
  if (unusableSuite) return { note: unusableSuite };
  const plural = (n: number, w: string) => `${n} ${n === 1 ? w : w.endsWith('y') ? `${w.slice(0, -1)}ies` : /(x|s|ch|sh)$/.test(w) ? `${w}es` : `${w}s`}`;
  if (!ran && !rejected && !unusable && modelError) return { note: `The model was unavailable while writing a fix (${modelError}); no candidate fix was tested.` };
  if (!ran) {
    const why = [
      rejected && `${plural(rejected, 'candidate')} changed files a fix may not touch`,
      unusable && `${plural(unusable, 'reply')} ${unusable === 1 ? 'was' : 'were'} unusable (cut off, without complete FILE or EDIT blocks, or with edits that did not match the source)`,
      modelFailures && `the model failed ${plural(modelFailures, 'time')} (${modelError})`,
    ].filter(Boolean).join('; ');
    return { note: `No candidate fix was tested: ${why || 'no attempt produced a candidate'}.` };
  }
  return { note: `${plural(ran, 'candidate fix')} ran and none passed both the repro test and the full suite${rejected ? `; ${rejected} more ${rejected === 1 ? 'was' : 'were'} rejected before running` : ''}${unusable ? `; ${plural(unusable, 'reply')} ${unusable === 1 ? 'was' : 'were'} unusable` : ''}${modelFailures ? `; the model failed ${plural(modelFailures, 'time')} (${modelError})` : ''}.` };
}

const s7 = (sha?: string) => sha?.slice(0, 7) ?? '';
const who = (c?: Commit) => c?.author.replace(/ <.*>/, '');

async function summarize(llm: LlmClient, alert: Alert, sig: ErrorSignature, outcome: Outcome, suspect: Commit | undefined, fix: Report['fix'], hyps: Hypothesis[]): Promise<string> {
  const cause = outcome.confirmedSha && suspect
    ? `CONFIRMED cause: ${suspect.shortSha} "${suspect.subject}" by ${who(suspect)}.`
    : suspect ? `SUSPECTED, NOT PROVEN: ${suspect.shortSha} "${suspect.subject}" by ${who(suspect)}.` : 'No suspect commit.';
  const facts = [
    `Alert: ${alert.title}`,
    `Error: ${sig.name}: ${sig.message} (${sig.count}x)`,
    `Outcome: ${OUTCOME_LABEL[outcome.status]}`,
    cause,
    ...outcome.reasons.map((r) => `Fact: ${r}`),
    outcome.fixReadiness === 'verified' && fix ? `Verified fix: ${fix.summary}` : 'No verified fix.',
    `Ruled out: ${hyps.filter((h) => h.status === 'eliminated').map((h) => h.title).join('; ') || 'nothing'}`,
    ...(outcome.leading ? [`Favoured explanation, NOT PROVEN (not a code change): ${outcome.leading.title}`] : []),
    ...(outcome.nextChecks ?? []).map((x) => `Next check: ${x}`),
  ].join('\n');
  return llm.chat({
    purpose: 'write root cause summary',
    maxTokens: 2000,
    system: 'You write incident root-cause statements for on-call engineers: 2-3 plain sentences, specific, no markdown. State only what the facts say. Never state a cause as fact unless the facts say CONFIRMED: not a commit, not a dependency, not traffic or data. If the outcome is not a confirmed cause, say that the cause is not proven, then say what the evidence shows and what it favours, in those words. Call a commit the cause only if the facts say CONFIRMED; if it is SUSPECTED, say it is suspected and not proven. Never say a fix is verified unless the facts list a verified fix.',
    user: `${facts}\n${suspect ? `\nDiff of the ${outcome.confirmedSha ? 'confirmed' : 'suspected'} commit:\n${suspect.diff.slice(0, 4000)}` : ''}\n\nWrite the root cause statement.`,
  });
}

/** "Errors appear only on ..." for a commit whose releases are the only ones failing. `commit` is
 *  omitted when the release is the commit itself. */
export function onlyOnReleases(releases: string[], commit: { sha: string; firstShipped: string } | undefined, prev?: string): string {
  const what = commit ? `${commit.sha} (first shipped in ${commit.firstShipped})` : 'this commit';
  const where = releases.length > 1
    ? `releases ${releases.join(', ')}, all of which contain ${what}`
    : `release ${releases[0]}, which ${commit ? `contains ${what}` : 'is this commit'}`;
  return `Errors appear only on ${where}; ${prev ? `none on ${prev}` : 'no earlier release to compare'}`;
}

/** The summary without the model, from the recorded outcome. Used when the model call fails. */
export function factualSummary(alert: Alert, sig: ErrorSignature, outcome: Outcome, suspect: Commit | undefined, fix: Report['fix']): string {
  const err = `${sig.name}${sig.code ? ` (${sig.code})` : ''} on ${alert.signal.route}, ${sig.count} times`;
  const c = suspect ? `${suspect.shortSha} "${suspect.subject}"${who(suspect) ? ` by ${who(suspect)}` : ''}` : '';
  switch (outcome.status) {
    case 'verified_fix':
      return `${err}, caused by ${c}. The repro test passes on its parent ${s7(outcome.parentSha)} and fails on ${suspect!.shortSha} and on the deploy ${s7(outcome.deploySha)}. A fix to ${fix?.files.join(', ')} passes the repro test and the full suite on a clean checkout of the deploy.`;
    case 'cause_confirmed':
      return `${err}, caused by ${c}. The repro test passes on its parent ${s7(outcome.parentSha)} and fails on ${suspect!.shortSha} and on the deploy ${s7(outcome.deploySha)}. No fix passed verification: ${outcome.reasons.at(-1)} Roll back ${s7(outcome.deploySha)} or fix it by hand.`;
    case 'correlated':
      return `${err}. The likeliest cause is ${c}, from deploy timing and the stack trace, but it is not proven: ${outcome.reasons[0]}`;
    default:
      return `${err}. No commit is confirmed as the cause: ${outcome.reasons[0]}${outcome.leading ? ` The evidence favours ${KIND_NAME[outcome.leading.kind]}: ${outcome.leading.evidence.join('; ')}.` : ''}${outcome.nextChecks?.[0] ? ` Next: ${outcome.nextChecks[0]}` : ''}`;
  }
}
