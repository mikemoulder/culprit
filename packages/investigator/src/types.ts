export interface Alert {
  id: string;
  ts: string;
  service: string;
  env: string;
  severity: string;
  title: string;
  signal: { route: string; errorRate: number; window: string; threshold: number };
  release: string;
  repo: string;
  logFile: string;
  deploysFile: string;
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
}

export interface TimelineItem {
  ts: string;
  kind: 'commit' | 'deploy' | 'first_error' | 'error_spike' | 'alert';
  title: string;
  ref?: string;
  author?: string;
}

export type HypothesisKind = 'code_change' | 'config_change' | 'dependency_change' | 'traffic_or_data' | 'infrastructure';

export interface Hypothesis {
  id: string;
  kind: HypothesisKind;
  title: string;
  rationale: string;
  suspectSha?: string;
  status: 'open' | 'supported' | 'eliminated' | 'confirmed';
  evidence: Evidence[];
}

export interface Evidence {
  kind: 'log' | 'diff' | 'deploy' | 'test' | 'stat';
  summary: string;
  ref?: string;
  supports: boolean;
}

export interface TestRun {
  label: string;
  sha: string;
  passed: boolean;
  durationMs: number;
  output: string;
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

export interface Report {
  alertId: string;
  rootCause: string;
  guiltySha?: string;
  guiltySubject?: string;
  guiltyAuthor?: string;
  parentSha?: string;
  /** The failing deploy's commit; the fix diff applies on top of it. */
  deploySha?: string;
  service?: string;
  confidence: 'high' | 'medium' | 'low';
  confidenceReason: string;
  reproTest?: { path: string; code: string; failsOnGuilty: boolean; passesOnParent: boolean };
  fix?: { diff: string; verified: boolean; summary: string };
  hypotheses: Hypothesis[];
  timeline: TimelineItem[];
  llmCalls: LlmCall[];
  durationMs: number;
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
