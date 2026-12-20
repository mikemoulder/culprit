export interface Alert {
  id: string;
  ts: string;
  service: string;
  env: string;
  severity: string;
  title: string;
  signal: { route: string; errorRate: number; window: string; threshold: number };
  release: string;
  /** What the alert is about, when the source knows it (e.g. a Sentry issue): used to pick the error group. */
  signature?: { name?: string; code?: string; message?: string };
  repo: string;
  logFile: string;
  deploysFile: string;
  /** End of the evidence window (logs up to here). Defaults to ts. A webhook arrives after the event it
   *  reports, and the matching log line may be written after the event time. */
  evidenceUntil?: string;
  /** The full test suite as argv, from the service registry. Default: npm test --silent. */
  testCommand?: string[];
}

export interface LogEvent {
  ts: string;
  level: string;
  event: string;
  release: string;
  requestId?: string;
  route?: string;
  status?: number;
  ms?: number;
  error?: { name: string; code?: string; message: string; stack?: string };
  /** A call this service made to a dependency, and how it went. */
  upstream?: { service: string; status?: number; ms?: number; error?: string };
  /** The request's input shape: field name -> value type (e.g. discountCode: "null"). No values. */
  input?: Record<string, string>;
}

export interface Deploy {
  ts: string;
  sha: string;
  shortSha: string;
  env: string;
  note?: string;
}

export interface Commit {
  sha: string;
  shortSha: string;
  author: string;
  /** When it landed on the branch (committer date), which is what matters for deploys. */
  date: string;
  subject: string;
  body: string;
  files: string[];
  diff: string;
}

/** A group of identical failures, keyed by error name + code + top app frame. */
export interface ErrorSignature {
  key: string;
  name: string;
  code?: string;
  message: string;
  sampleStack: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  releases: Record<string, number>;
  routes: Record<string, number>;
  /** Repo-relative files that appear in the stack trace, innermost first. */
  stackFiles: string[];
  /** How completely the sample stack maps to the repository. Absent in cases recorded before it existed. */
  path?: { frames: number; unmapped: string[]; ambiguous: { path: string; candidates: string[] }[]; compiled: string[]; complete: boolean };
}

export interface TimelineItem {
  ts: string;
  kind: 'commit' | 'deploy' | 'first_error' | 'error_spike' | 'alert';
  title: string;
  ref?: string;
  author?: string;
}

export type HypothesisKind = 'code_change' | 'config_change' | 'dependency_change' | 'traffic_or_data' | 'infrastructure' | 'input_data';

export interface Hypothesis {
  id: string;
  kind: HypothesisKind;
  title: string;
  rationale: string;
  suspectSha?: string;
  /** The model's own wording for ideas filed under this check. Shown, never judged: the status
   *  applies only to `title`, which states exactly what the check tested. */
  proposals?: string[];
  /** unknown: no evidence either way, which is not the same as ruled out. */
  status: 'open' | 'supported' | 'eliminated' | 'confirmed' | 'unknown';
  evidence: Evidence[];
}

export interface Evidence {
  kind: 'log' | 'diff' | 'deploy' | 'test' | 'stat';
  summary: string;
  ref?: string;
  supports: boolean;
  /** The check could not be made (e.g. no baseline). Counts neither for nor against. */
  unknown?: boolean;
}

/** What a run was for. Only runs with a role count as proof; rejected attempts carry none. */
export type RunRole =
  | 'parent' | 'suspect' | 'deploy' | 'bisect' | 'last_healthy'
  | 'baseline_suite' | 'clean_repro' | 'clean_suite';

export interface TestRun {
  label: string;
  sha: string;
  passed: boolean;
  durationMs: number;
  output: string;
  role?: RunRole;
  /** True when the checkout carried the candidate patch. */
  patched?: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  /** Set when the process could not be started at all. */
  spawnError?: string;
  /** How the process was contained: bwrap (no network, no home) or env (minimal environment only). */
  isolation?: 'bwrap' | 'env';
  /** The command run in the checkout (argv; the Node binary shown as "node"). */
  command?: string[];
}

export interface LlmCall {
  purpose: string;
  requestedModel: string;
  servedModel: string;
  ms: number;
  promptTokens?: number;
  completionTokens?: number;
  traceId?: string;
  finishReason?: string;
}

export type OutcomeStatus = 'verified_fix' | 'cause_confirmed' | 'correlated' | 'inconclusive';
export type FixReadiness = 'verified' | 'unverified' | 'not_attempted';

/** A recorded run, by reference, as the outcome cites it. */
export interface RunRef { label: string; sha: string; passed: boolean; role: RunRole }

/**
 * The single verdict every surface reads. Derived from recorded runs by decideOutcome();
 * nothing else may decide whether a cause is confirmed or a fix is verified.
 */
export interface Outcome {
  status: OutcomeStatus;
  /** Best candidate from correlation or bisect, proven or not. */
  suspectedSha?: string;
  /** Set only when the proof gate passed. */
  confirmedSha?: string;
  parentSha?: string;
  deploySha: string;
  causeConfidence: 'high' | 'medium' | 'low';
  fixReadiness: FixReadiness;
  /** One sentence for headers and lists. */
  headline: string;
  /** Why the outcome is what it is, one fact per line, from the recorded runs. */
  reasons: string[];
  /** The runs the cause rests on, when the gate passed. */
  proof?: {
    parent: RunRef; suspect: RunRef; deploy: RunRef;
    /** same_error: the test raises the production error. same_path: an assertion fails in code on the failing path. */
    relevance: 'same_error' | 'same_path';
    relevanceDetail: string;
  };
  /** Independent re-verification of the exported patch on a clean checkout of the deploy. */
  fixCheck?: { repro: RunRef; suite: RunRef; baseline: RunRef; baselineTests: number; suiteTests: number; treeHash: string };
  /** When no commit is confirmed: the explanation the evidence favours, and why. */
  leading?: { kind: HypothesisKind; title: string; evidence: string[] };
  /** What someone on call should check next. */
  nextChecks?: string[];
  /** Saved before the outcome model existed and reconstructed from its events. */
  legacy?: boolean;
}

export interface Report {
  alertId: string;
  rootCause: string;
  /** True when rootCause was written from the facts without the model. */
  rootCauseDeterministic?: boolean;
  /** Which existing test came closest and what its code allowed (only for a confirmed cause). */
  ciGap?: CiGap;
  outcome: Outcome;
  /** The suspected commit (see outcome for whether it is proven). */
  suspectSha?: string;
  suspectSubject?: string;
  suspectAuthor?: string;
  parentSha?: string;
  /** The failing deploy's commit; the fix diff applies on top of it. */
  deploySha?: string;
  service?: string;
  reproTest?: { path: string; code: string };
  /** A candidate fix. Whether it is verified is outcome.fixReadiness, not a field here. */
  fix?: { diff: string; summary: string; files: string[]; treeHash?: string };
  /** Every run that counts as proof, in the order it happened. */
  proofRuns?: TestRun[];
  hypotheses: Hypothesis[];
  timeline: TimelineItem[];
  llmCalls: LlmCall[];
  durationMs: number;
  /** @deprecated pre-outcome reports only */
  guiltySha?: string;
  /** @deprecated pre-outcome reports only */
  guiltySubject?: string;
  /** @deprecated pre-outcome reports only */
  guiltyAuthor?: string;
  /** @deprecated pre-outcome reports only */
  confidence?: 'high' | 'medium' | 'low';
  /** @deprecated pre-outcome reports only */
  confidenceReason?: string;
}

export type InvestigationEvent =
  | { type: 'step'; step: string; status: 'running' | 'done' | 'failed' | 'skipped'; detail?: string }
  | { type: 'signatures'; items: ErrorSignature[] }
  | { type: 'timeline'; items: TimelineItem[] }
  | { type: 'hypotheses'; items: Hypothesis[] }
  | { type: 'hypothesis'; item: Hypothesis }
  | { type: 'test_run'; run: TestRun }
  | { type: 'llm_call'; call: LlmCall }
  | { type: 'artifact'; name: 'repro_test' | 'fix_diff'; content: string }
  | { type: 'report'; report: Report };

export type Emit = (e: InvestigationEvent) => void;

export interface Allowance { kind: 'tolerance' | 'stub'; file: string; line: number; code: string; note: string }
export interface CiGap {
  suite?: { passed: boolean; tests: number | null };
  closest?: { path: string; imports: string[] };
  allowances: Allowance[];
  summary: string;
}
