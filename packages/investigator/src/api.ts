// The public API of the culprit-ai package. Kept small on purpose: everything here is a promise.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { buildBundle, scrub, type BundleFile } from './bundle.js';
import { alertFor, checkInputs, type CaseInput, type CheckedInput, type InputProblem } from './inputs.js';
import { investigate as runInvestigation } from './investigate.js';
import type { Alert, InvestigationEvent, Report } from './types.js';

import { OUTCOME_LABEL } from './proof.js';

export { checkInputs, OUTCOME_LABEL };
export type { CaseInput, CheckedInput, InputProblem, BundleFile };
export type { Alert, Evidence, Hypothesis, HypothesisKind, InvestigationEvent, LlmCall, Outcome, OutcomeStatus, FixReadiness, Report, RunRef, RunRole, TestRun, TimelineItem } from './types.js';

/** The inputs did not pass checkInputs. `problems` says what to change, file and line included. */
export class InputError extends Error {
  constructor(readonly problems: InputProblem[]) {
    super(`Culprit cannot start: ${problems.map((p) => `${p.file ? `${p.file}${p.line ? `:${p.line}` : ''}: ` : ''}${p.message}`).join('; ')}`);
    this.name = 'InputError';
  }
}

export interface InvestigateOptions {
  /** Called with every event as the investigation runs (steps, test runs, model calls...). */
  onEvent?: (e: InvestigationEvent) => void;
  /** Run the model-written tests without bubblewrap. Off by default: without a sandbox Culprit refuses to start. */
  allowUnsandboxed?: boolean;
  /** A folder for temporary work (a private clone and test checkouts). Default: a new folder in the system temp folder, removed afterwards. When you pass one, you remove it. */
  workDir?: string;
}

export interface CaseResult {
  id: string;
  report: Report;
  events: InvestigationEvent[];
  /** The case file: postmortem, manifest, proof runs, repro test, patch and verify.sh. Secrets and local paths removed. */
  caseFile: BundleFile[];
  /** True when proven: report.outcome.status is verified_fix or cause_confirmed. */
  proven: boolean;
}

const caseId = (now = new Date()) => `case-${now.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Investigate an incident in a Node.js service: find the commit that caused it, prove it with a test that
 * fails on that commit and passes on its parent, and check a fix against that test and the full suite.
 *
 * Your repository is only read. Culprit works in a private clone in the temp folder, so your working tree,
 * branch, index and worktree list do not change. Log excerpts, commit diffs and source files are sent to
 * Fireworks AI (FIREWORKS_API_KEY) to propose hypotheses, tests and fixes; what counts as proof is decided
 * from test runs on your machine, not by the model.
 */
export async function investigate(input: CaseInput, opts: InvestigateOptions = {}): Promise<CaseResult> {
  // With a workDir of the caller's, the temp folder is not used, so it is not probed.
  const checked = checkInputs(input, { allowUnsandboxed: opts.allowUnsandboxed, tempDir: opts.workDir ? false : undefined });
  if (!checked.ok) throw new InputError(checked.problems);
  const id = caseId();
  const ownWork = !opts.workDir;
  const work = opts.workDir ? resolve(opts.workDir) : mkdtempSync(join(tmpdir(), 'culprit-'));
  mkdirSync(work, { recursive: true });
  const events: InvestigationEvent[] = [];
  try {
    const mirror = join(work, 'repo');
    // A clone that borrows the repository's objects: nothing is written to the original.
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', checked.repo!, mirror], { stdio: ['ignore', 'ignore', 'pipe'] });
    const logFile = join(work, 'logs.jsonl'), deploysFile = join(work, 'deploys.jsonl');
    writeFileSync(logFile, checked.logs.map((l) => JSON.stringify(l)).join('\n') + '\n');
    writeFileSync(deploysFile, checked.deploys.map((d) => JSON.stringify(d)).join('\n') + '\n');
    const alert = alertFor(input, checked, id, { repo: mirror, logFile, deploysFile });
    const deps = join(checked.repo!, 'node_modules');
    const report = await runInvestigation(alert, (e) => { events.push(e); opts.onEvent?.(e); }, {
      workDir: join(work, '.culprit-work', id),
      dependencies: existsSync(deps) ? deps : undefined,
      readDotEnv: false,
    });
    const shown: Alert = { ...alert, repo: checked.repo!, logFile: resolve(input.logs), deploysFile: resolve(input.deploys) };
    const caseFile = buildBundle({ id, alert, report, events });
    caseFile.push({ path: 'report.json', content: scrub(JSON.stringify({ alert: { ...shown, repo: '<repo>', logFile: '<logs>', deploysFile: '<deploys>' }, report }, null, 2), mirror) + '\n' });
    const proven = report.outcome.status === 'verified_fix' || report.outcome.status === 'cause_confirmed';
    return { id, report, events, caseFile, proven };
  } finally {
    if (ownWork) rmSync(work, { recursive: true, force: true });
  }
}

/** Write a case file to a folder (created if needed). Returns the paths written. verify.sh is made executable. */
export function writeCaseFile(dir: string, files: BundleFile[]): string[] {
  const root = resolve(dir);
  const written: string[] = [];
  for (const f of files) {
    const target = resolve(root, f.path);
    if (!target.startsWith(root + sep)) throw new Error(`refusing to write outside ${root}: ${f.path}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content, { mode: f.path.endsWith('.sh') ? 0o755 : 0o644 });
    written.push(target);
  }
  return written;
}
