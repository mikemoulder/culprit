import { join } from 'node:path';
import { Llm, extractCode } from './llm.js';
import { Sandbox, isBrokenTest, summarizeRun } from './sandbox.js';
import { commitsBetween, fileAt, git, groupErrors, parentOf, readDeploys, readLogs, releaseStats } from './sources.js';
import type { Alert, Commit, Deploy, Emit, ErrorSignature, Evidence, Hypothesis, HypothesisKind, Report, TestRun, TimelineItem } from './types.js';

export interface InvestigateOptions {
  /** Where sandboxes live. Defaults to <repo>/../.culprit-work/<alert id>. */
  workDir?: string;
  maxReproAttempts?: number;
  maxFixAttempts?: number;
  keepSandboxes?: boolean;
}

const SOURCE_FILE = /\.(m?js|ts|json)$/;
const CONFIG_FILE = /(^|\/)(config|settings)[^/]*\.(m?js|ts|json|ya?ml)$|(^|\/)\.env/;
const DEP_FILE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock)$/;

export async function investigate(alert: Alert, emit: Emit, opts: InvestigateOptions = {}): Promise<Report> {
  const started = performance.now();
  const llm = new Llm(emit);
  const repo = alert.repo;
  const sandbox = new Sandbox(repo, opts.workDir ?? join(repo, '..', '.culprit-work', alert.id));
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
    const ctx = await step('gather', () => gather(alert), (c) => `${c.signatures.reduce((n, s) => n + s.count, 0)} errors in ${c.signatures.length} group(s), ${c.candidates.length} commit(s) since last healthy deploy ${c.lastGood?.shortSha ?? '(none)'}`);
    emit({ type: 'signatures', items: ctx.signatures });
    const sig = ctx.signatures[0];
    if (!sig) throw new Error('No server errors found in the logs for this alert.');

    // 2. Timeline ----------------------------------------------------------------
    const timeline = await step('timeline', () => buildTimeline(alert, ctx), (t) => `${t.length} events`);
    emit({ type: 'timeline', items: timeline });

    // 3. Hypotheses: proposed by the model, checked against the evidence ---------
    const hypotheses = await step('hypotheses', () => proposeHypotheses(llm, alert, ctx, sig), (h) => `${h.length} hypotheses`);
    emit({ type: 'hypotheses', items: hypotheses });
    await step('check', async () => {
      await Promise.all(hypotheses.map(async (h) => {
        checkHypothesis(h, ctx, sig);
        emit({ type: 'hypothesis', item: h });
      }));
    }, () => {
      const alive = hypotheses.filter((h) => h.status !== 'eliminated');
      return `${hypotheses.length - alive.length} eliminated, ${alive.length} remaining`;
    });

    // 4. Pick the suspect commit ------------------------------------------------
    const codeSuspects = hypotheses
      .filter((h) => h.kind === 'code_change' && h.status === 'supported' && h.suspectSha)
      .sort((a, b) => score(b) - score(a));
    const suspectHyp = codeSuspects[0];
    const suspect = suspectHyp ? ctx.candidates.find((c) => c.sha === suspectHyp.suspectSha) : undefined;

    let repro: Report['reproTest'];
    let fix: Report['fix'];
    if (suspect) {
      // 5. Reproduce: a test that fails on the suspect and passes on its parent ----
      repro = await step('reproduce', () => reproduce(llm, sandbox, repo, suspect, sig, emit, opts.maxReproAttempts ?? 3),
        (r) => (r ? `repro test fails on ${suspect.shortSha}, passes on parent` : 'could not reproduce'));
      if (repro) {
        suspectHyp!.status = 'confirmed';
        suspectHyp!.evidence.push({ kind: 'test', summary: `Repro test fails on ${suspect.shortSha} and passes on its parent`, ref: repro.path, supports: true });
        emit({ type: 'hypothesis', item: suspectHyp! });
        emit({ type: 'artifact', name: 'repro_test', content: repro.code });

        // 6. Fix: must pass the repro test and the full existing suite -----------
        fix = await step('fix', () => proposeFix(llm, sandbox, repo, ctx.badDeploy.sha, suspect, repro!, sig, emit, opts.maxFixAttempts ?? 3),
          (f) => (f?.verified ? 'fix verified: repro test and full suite pass' : 'no verified fix; recommend rollback'));
        if (fix) emit({ type: 'artifact', name: 'fix_diff', content: fix.diff });
      }
    } else {
      emit({ type: 'step', step: 'reproduce', status: 'skipped', detail: 'no code change is supported by the evidence' });
    }

    // 7. Report --------------------------------------------------------------------
    const { confidence, reason } = rateConfidence(suspect, repro, fix, codeSuspects.length);
    const rootCause = await step('report', () => summarize(llm, alert, sig, suspect, repro, fix, hypotheses), () => 'report ready');
    const report: Report = {
      alertId: alert.id,
      rootCause,
      guiltySha: suspect?.sha,
      guiltySubject: suspect?.subject,
      guiltyAuthor: suspect?.author.replace(/ <.*>/, ''),
      parentSha: suspect ? parentOf(repo, suspect.sha) ?? undefined : undefined,
      service: alert.service,
      confidence,
      confidenceReason: reason,
      reproTest: repro,
      fix,
      hypotheses,
      timeline,
      llmCalls: llm.calls,
      durationMs: Math.round(performance.now() - started),
    };
    emit({ type: 'report', report });
    return report;
  } finally {
    if (!opts.keepSandboxes) sandbox.cleanup();
  }
}

// ---------------------------------------------------------------------------------

interface Context {
  repo: string;
  signatures: ErrorSignature[];
  deploys: Deploy[];
  badDeploy: Deploy;
  lastGood?: Deploy;
  candidates: Commit[];
  stats: ReturnType<typeof releaseStats>;
}

function gather(alert: Alert): Context {
  const logs = readLogs(alert.logFile);
  const deploys = readDeploys(alert.deploysFile).filter((d) => d.ts <= alert.ts).sort((a, b) => a.ts.localeCompare(b.ts));
  const badDeploy = [...deploys].reverse().find((d) => d.shortSha === alert.release || d.sha.startsWith(alert.release)) ?? deploys.at(-1);
  if (!badDeploy) throw new Error('No deploy records found before the alert.');
  const stats = releaseStats(logs);
  // Last deploy before the bad one whose release served traffic without server errors.
  const lastGood = [...deploys].reverse().find((d) => d.ts < badDeploy.ts && d.sha !== badDeploy.sha && (stats[d.shortSha]?.errors5xx ?? 0) === 0);
  const signatures = groupErrors(logs.filter((l) => l.ts >= (lastGood?.ts ?? '')), alert.repo);
  const candidates = commitsBetween(alert.repo, lastGood?.sha, badDeploy.sha);
  return { repo: alert.repo, signatures, deploys, badDeploy, lastGood, candidates, stats };
}

function buildTimeline(alert: Alert, ctx: Context): TimelineItem[] {
  const items: TimelineItem[] = [];
  if (ctx.lastGood) items.push({ ts: ctx.lastGood.ts, kind: 'deploy', title: `Deploy ${ctx.lastGood.shortSha} (last healthy release)`, ref: ctx.lastGood.sha });
  for (const c of ctx.candidates) items.push({ ts: c.date, kind: 'commit', title: `${c.shortSha} ${c.subject}`, ref: c.sha, author: c.author.replace(/ <.*>/, '') });
  items.push({ ts: ctx.badDeploy.ts, kind: 'deploy', title: `Deploy ${ctx.badDeploy.shortSha}`, ref: ctx.badDeploy.sha });
  const sig = ctx.signatures[0];
  if (sig) {
    items.push({ ts: sig.firstSeen, kind: 'first_error', title: `First ${sig.name}${sig.code ? ` (${sig.code})` : ''}: ${sig.message.slice(0, 90)}` });
    const s = ctx.stats[ctx.badDeploy.shortSha];
    if (s) items.push({ ts: sig.lastSeen, kind: 'error_spike', title: `${s.errors5xx}/${s.requests} requests failing on ${ctx.badDeploy.shortSha} (${Math.round((100 * s.errors5xx) / Math.max(s.requests, 1))}%)` });
  }
  items.push({ ts: alert.ts, kind: 'alert', title: `Alert: ${alert.title}` });
  return items.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const KINDS: HypothesisKind[] = ['code_change', 'config_change', 'dependency_change', 'traffic_or_data', 'infrastructure'];

async function proposeHypotheses(llm: Llm, alert: Alert, ctx: Context, sig: ErrorSignature): Promise<Hypothesis[]> {
  const commits = ctx.candidates.map((c) => `- ${c.shortSha} "${c.subject}" by ${c.author.replace(/ <.*>/, '')}; files: ${c.files.join(', ')}`).join('\n');
  const reply = await llm.json<{ hypotheses: { kind: string; title: string; rationale: string; suspectSha?: string }[] }>({
    purpose: 'propose hypotheses',
    maxTokens: 4000,
    system: 'You are a senior site reliability engineer triaging a production incident. Be concrete and skeptical. Reply with JSON only.',
    user: `Alert: ${alert.title} (${alert.signal.route}, error rate ${alert.signal.errorRate})
Dominant error (${sig.count} occurrences, first seen ${sig.firstSeen}): ${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}
Stack:
${sig.sampleStack.split('\n').slice(0, 8).join('\n')}

Errors by release: ${JSON.stringify(sig.releases)}
Request stats by release: ${JSON.stringify(ctx.stats)}
Last healthy deploy: ${ctx.lastGood?.shortSha ?? 'unknown'}; failing deploy: ${ctx.badDeploy.shortSha}
Commits between them:
${commits || '(none)'}

List 3 to 5 competing hypotheses for the root cause, most likely first. Include at least one that is NOT a code change.
JSON shape: {"hypotheses":[{"kind":"code_change|config_change|dependency_change|traffic_or_data|infrastructure","title":"short","rationale":"one sentence citing the evidence","suspectSha":"short sha, only for code_change"}]}`,
  });
  const hyps: Hypothesis[] = [];
  for (const h of reply.hypotheses ?? []) {
    const kind = (KINDS.includes(h.kind as HypothesisKind) ? h.kind : 'infrastructure') as HypothesisKind;
    const commit = h.suspectSha ? ctx.candidates.find((c) => c.sha.startsWith(h.suspectSha!) || c.shortSha === h.suspectSha) : undefined;
    if (kind === 'code_change' && !commit) continue; // a code hypothesis must name a real candidate commit
    if (kind === 'code_change' && hyps.some((x) => x.suspectSha === commit!.sha)) continue; // one hypothesis per commit
    if (kind !== 'code_change' && hyps.some((x) => x.kind === kind)) continue; // one per non-code category
    hyps.push({ id: `h${hyps.length + 1}`, kind, title: h.title, rationale: h.rationale, suspectSha: commit?.sha, status: 'open', evidence: [] });
  }
  // Never let the model's list hide a candidate: every commit in range gets a hypothesis.
  for (const c of ctx.candidates) {
    if (!hyps.some((h) => h.suspectSha === c.sha)) {
      hyps.push({ id: `h${hyps.length + 1}`, kind: 'code_change', title: `Regression in ${c.shortSha} "${c.subject}"`, rationale: 'Shipped in the failing deploy.', suspectSha: c.sha, status: 'open', evidence: [] });
    }
  }
  for (const k of ['config_change', 'traffic_or_data'] as const) {
    if (!hyps.some((h) => h.kind === k)) hyps.push({ id: `h${hyps.length + 1}`, kind: k, title: k === 'config_change' ? 'Configuration change' : 'Unusual traffic or input data', rationale: 'Baseline alternative to a code regression.', status: 'open', evidence: [] });
  }
  return hyps;
}

/** Deterministic checks: each hypothesis is supported or eliminated by evidence, not by the model's opinion. */
function checkHypothesis(h: Hypothesis, ctx: Context, sig: ErrorSignature) {
  const ev = (e: Evidence) => h.evidence.push(e);
  const changed = ctx.candidates.flatMap((c) => c.files);
  const goodRelease = ctx.lastGood?.shortSha;
  const good = goodRelease ? ctx.stats[goodRelease] : undefined;
  const bad = ctx.stats[ctx.badDeploy.shortSha];

  switch (h.kind) {
    case 'code_change': {
      const c = ctx.candidates.find((x) => x.sha === h.suspectSha)!;
      const overlap = c.files.filter((f) => sig.stackFiles.includes(f));
      const onlyNew = Object.keys(sig.releases).every((r) => r === ctx.badDeploy.shortSha);
      ev({ kind: 'deploy', summary: onlyNew ? `Errors appear only on release ${ctx.badDeploy.shortSha}${ctx.badDeploy.sha === c.sha ? ' (this commit)' : `, which first shipped ${c.shortSha}`}; ${goodRelease ? `none on ${goodRelease}` : 'no earlier errors'}` : `Errors also occur on releases without ${c.shortSha}: ${Object.keys(sig.releases).join(', ')}`, ref: ctx.badDeploy.sha, supports: onlyNew });
      // The stack may not touch the changed file directly (e.g. a bad value computed upstream).
      // Ask: does the changed file feed a file in the stack trace?
      const upstream = overlap.length ? [] : c.files.filter((f) => SOURCE_FILE.test(f) && sig.stackFiles.some((s) => importsFrom(ctx, s, f)));
      if (overlap.length) ev({ kind: 'diff', summary: `Changed ${overlap.join(', ')}, which is in the failing stack trace`, ref: c.sha, supports: true });
      else if (upstream.length) ev({ kind: 'diff', summary: `Changed ${upstream.join(', ')}, which feeds data into the failing code path (${sig.stackFiles.slice(0, 2).join(' → ')})`, ref: c.sha, supports: true });
      else ev({ kind: 'diff', summary: `None of ${c.files.join(', ')} is on the failing code path`, ref: c.sha, supports: false });
      const codeFiles = c.files.filter((f) => SOURCE_FILE.test(f) && !/\.md$/.test(f));
      if (!codeFiles.length) ev({ kind: 'diff', summary: 'Commit changes no executable code', ref: c.sha, supports: false });
      break;
    }
    case 'config_change': {
      const cfg = changed.filter((f) => CONFIG_FILE.test(f));
      ev(cfg.length
        ? { kind: 'diff', summary: `Config files changed in the failing deploy: ${cfg.join(', ')}`, supports: true }
        : { kind: 'diff', summary: `No config or environment files changed between ${goodRelease ?? 'the last deploy'} and ${ctx.badDeploy.shortSha}`, supports: false });
      if (/config/i.test(sig.message)) ev({ kind: 'log', summary: 'Error message mentions configuration', supports: true });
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
      if (good && bad) {
        const rate = (s: typeof good) => s.requests / Math.max(1, (Date.parse(s.last) - Date.parse(s.first)) / 1000);
        const ratio = rate(bad) / Math.max(rate(good), 0.001);
        const similar = ratio < 2;
        ev({ kind: 'stat', summary: `Request rate ${rate(bad).toFixed(1)}/s on ${ctx.badDeploy.shortSha} vs ${rate(good).toFixed(1)}/s on ${goodRelease} (${similar ? 'similar' : `${ratio.toFixed(1)}x higher`})`, supports: !similar });
        ev({ kind: 'stat', summary: `Previous release served ${good.requests} requests with ${good.errors5xx} server errors; the same kind of traffic fails on the new release`, supports: good.errors5xx > 0 });
      } else {
        ev({ kind: 'stat', summary: 'No baseline traffic to compare against', supports: true });
      }
      break;
    }
    case 'infrastructure': {
      const infra = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|out of memory|ENOSPC|socket hang up/i.test(sig.message + sig.sampleStack);
      ev(infra
        ? { kind: 'log', summary: 'Error indicates a network or resource failure', supports: true }
        : { kind: 'log', summary: `Errors are application exceptions (${sig.name}) thrown from app code (${sig.stackFiles[0] ?? 'unknown'}), not network or resource failures`, supports: false });
      break;
    }
  }
  const forCount = h.evidence.filter((e) => e.supports).length;
  const against = h.evidence.length - forCount;
  h.status = forCount > 0 && against === 0 ? 'supported' : forCount > against ? 'supported' : 'eliminated';
}

function importsFrom(ctx: Context, stackFile: string, changedFile: string): boolean {
  const src = fileAt(ctx.repo, ctx.badDeploy.sha, stackFile);
  if (!src) return false;
  const base = changedFile.replace(/^.*\//, '').replace(/\.(m?js|ts)$/, '');
  return new RegExp(`from\\s+['"][^'"]*${base}(\\.m?js|\\.ts)?['"]`).test(src);
}

const score = (h: Hypothesis) => h.evidence.filter((e) => e.supports).length - h.evidence.filter((e) => !e.supports).length;

// ---------------------------------------------------------------------------------

function existingTests(repo: string, sha: string): string[] {
  return git(repo, ['ls-tree', '-r', '--name-only', sha]).split('\n').filter((f) => /(^|\/)(test|tests|__tests__)\/|\.test\.(m?js|ts)$/.test(f));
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

async function reproduce(llm: Llm, sandbox: Sandbox, repo: string, suspect: Commit, sig: ErrorSignature, emit: Emit, maxAttempts: number): Promise<Report['reproTest']> {
  const parent = parentOf(repo, suspect.sha);
  if (!parent) return undefined;
  const tests = existingTests(repo, suspect.sha);
  const testDir = tests[0]?.includes('/') ? tests[0].slice(0, tests[0].lastIndexOf('/')) : 'test';
  const path = `${testDir}/culprit-repro.test.js`;
  const styleExample = tests.filter((t) => /\.test\./.test(t)).slice(0, 2);
  const context = sourceContext(repo, suspect.sha, [...sig.stackFiles, ...suspect.files.filter((f) => SOURCE_FILE.test(f)), 'package.json']);
  const examples = sourceContext(repo, suspect.sha, [...tests.filter((t) => !/\.test\./.test(t)), ...styleExample], 5000);

  const badDir = sandbox.checkout(suspect.sha, 'suspect');
  const goodDir = sandbox.checkout(parent, 'parent');
  let feedback = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const reply = await llm.chat({
      purpose: `write repro test (attempt ${attempt})`,
      maxTokens: 8000,
      system: 'You write minimal, deterministic regression tests that reproduce production failures. You test observable behavior through the real code path, never by re-implementing the code under test.',
      user: `Production error (${sig.count}x since deploy):
${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}
${sig.sampleStack.split('\n').slice(0, 8).join('\n')}

Suspect commit ${suspect.shortSha}: ${suspect.subject}
${suspect.body}
Diff:
${suspect.diff.slice(0, 8000)}

Source at the suspect commit:${context}

Existing tests, for style and helpers:${examples}

Write ONE test file at ${path} using node:test and node:assert/strict (ES modules, imports relative to ${testDir}/, e.g. '../src/...').
Requirements:
- It must FAIL on commit ${suspect.shortSha} for the same reason production fails, and PASS on its parent.
- Exercise the real code path that failed in production. Do not stub or mock the component that raised the error.
- Use realistic inputs similar to what production traffic would send. Keep it short: 1 to 3 test cases.
- Assert the property that production depends on, stated in the test name.
${feedback}
Reply with one sentence describing what the test checks, then the file in a single \`\`\`js code block.`,
    });
    const code = extractCode(reply);
    if (!code) { feedback = '\nYour previous reply had no ```js code block.'; continue; }

    sandbox.write(badDir, path, code);
    sandbox.write(goodDir, path, code);
    const [onBad, onGood] = await Promise.all([
      sandbox.runTestFile(badDir, path, 'repro on suspect', suspect.sha),
      sandbox.runTestFile(goodDir, path, 'repro on parent', parent),
    ]);
    emit({ type: 'test_run', run: onBad });
    emit({ type: 'test_run', run: onGood });

    const broken = isBrokenTest(onBad) ?? isBrokenTest(onGood);
    if (broken) { feedback = `\nYour previous test was invalid: ${broken}.\nOutput:\n${summarizeRun(onBad, 1500)}`; continue; }
    if (onBad.passed) { feedback = `\nYour previous test PASSED on the suspect commit, so it does not reproduce the failure. Target the exact property the production error is about.`; continue; }
    if (!onGood.passed) { feedback = `\nYour previous test also FAILED on the parent commit, so it tests something else. Output on parent:\n${summarizeRun(onGood, 1500)}`; continue; }
    return { path, code, failsOnGuilty: true, passesOnParent: true };
  }
  return undefined;
}

function parseFiles(reply: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const m of reply.matchAll(/(?:^|\n)#{0,3}\s*FILE:\s*`?([^\s`]+)`?\s*\n```[a-z]*\n([\s\S]*?)```/g)) files[m[1]] = m[2].trimEnd() + '\n';
  return files;
}

async function proposeFix(llm: Llm, sandbox: Sandbox, repo: string, headSha: string, suspect: Commit, repro: NonNullable<Report['reproTest']>, sig: ErrorSignature, emit: Emit, maxAttempts: number): Promise<Report['fix']> {
  const editable = suspect.files.filter((f) => SOURCE_FILE.test(f) && !/test/.test(f));
  const current = sourceContext(repo, headSha, editable);
  let feedback = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const dir = sandbox.checkout(headSha, `fix${attempt}`);
    const reply = await llm.chat({
      purpose: `write fix (attempt ${attempt})`,
      maxTokens: 10000,
      system: 'You are fixing a production regression. Make the smallest correct change. Keep the intent of the original commit unless it is fundamentally wrong. Do not touch tests.',
      user: `Production error: ${sig.name}${sig.code ? ` [${sig.code}]` : ''}: ${sig.message}

Guilty commit ${suspect.shortSha}: ${suspect.subject}
${suspect.diff.slice(0, 8000)}

Reproducing test (${repro.path}) — currently FAILS, must PASS after your fix:
\`\`\`js
${repro.code}\`\`\`

Current source (production HEAD ${headSha.slice(0, 7)}):${current}
${feedback}
First write 1-2 sentences explaining the fix. Then give the COMPLETE new content of each file you change, each as:
FILE: path/to/file
\`\`\`js
...full file...
\`\`\``,
    });
    const files = parseFiles(reply);
    const paths = Object.keys(files).filter((p) => editable.includes(p) || SOURCE_FILE.test(p));
    if (!paths.length) { feedback = '\nYour previous reply had no FILE blocks in the required format.'; continue; }
    for (const p of paths) sandbox.write(dir, p, files[p]);
    sandbox.write(dir, repro.path, repro.code);

    const [reproRun, suiteRun] = await Promise.all([
      sandbox.runTestFile(dir, repro.path, 'repro with fix', headSha),
      sandbox.runSuite(dir, 'full suite with fix', headSha),
    ]);
    emit({ type: 'test_run', run: reproRun });
    emit({ type: 'test_run', run: suiteRun });
    if (reproRun.passed && suiteRun.passed) {
      const diff = git(dir, ['diff', '--', ...paths]);
      const summary = reply.split('FILE:')[0].trim().split('\n').filter(Boolean).slice(0, 3).join(' ');
      return { diff, verified: true, summary };
    }
    feedback = `\nYour previous fix did not pass.${!reproRun.passed ? `\nRepro test output:\n${summarizeRun(reproRun, 1500)}` : ''}${!suiteRun.passed ? `\nExisting suite output:\n${summarizeRun(suiteRun, 1500)}` : ''}`;
  }
  return undefined;
}

function rateConfidence(suspect: Commit | undefined, repro: Report['reproTest'], fix: Report['fix'], suspects: number) {
  if (suspect && repro && fix?.verified) return { confidence: 'high' as const, reason: 'Reproduced: the test fails on the guilty commit, passes on its parent, and passes with the fix alongside the full existing suite.' };
  if (suspect && repro) return { confidence: 'high' as const, reason: 'Reproduced on the guilty commit and not on its parent, but no fix passed verification. Roll back.' };
  if (suspect) return { confidence: suspects > 1 ? 'low' as const : 'medium' as const, reason: `Correlated by deploy timing and the stack trace, but not reproduced${suspects > 1 ? `; ${suspects} commits remain plausible` : ''}.` };
  return { confidence: 'low' as const, reason: 'No code change is supported by the evidence.' };
}

async function summarize(llm: Llm, alert: Alert, sig: ErrorSignature, suspect: Commit | undefined, repro: Report['reproTest'], fix: Report['fix'], hyps: Hypothesis[]): Promise<string> {
  const facts = [
    `Alert: ${alert.title}`,
    `Error: ${sig.name}: ${sig.message} (${sig.count}x)`,
    suspect ? `Guilty commit: ${suspect.shortSha} "${suspect.subject}" by ${suspect.author.replace(/ <.*>/, '')}` : 'No guilty commit identified',
    repro ? 'Reproduced with a failing test' : 'Not reproduced',
    fix ? `Fix: ${fix.summary}` : 'No verified fix',
    `Eliminated: ${hyps.filter((h) => h.status === 'eliminated').map((h) => h.title).join('; ')}`,
  ].join('\n');
  return llm.chat({
    purpose: 'write root cause summary',
    maxTokens: 2000,
    system: 'You write incident root-cause statements for on-call engineers: 2-3 plain sentences, specific, no hedging beyond what the facts support, no markdown.',
    user: `${facts}\n${suspect ? `\nDiff of guilty commit:\n${suspect.diff.slice(0, 4000)}` : ''}\n\nWrite the root cause statement.`,
  });
}
