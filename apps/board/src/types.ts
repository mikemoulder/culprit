export type {
  Alert, ErrorSignature, Hypothesis, Evidence, InvestigationEvent, LlmCall, Report, RunRole, TestRun, TimelineItem,
} from '../../../packages/investigator/src/types';

export type OutcomeStatus = import('../../../packages/investigator/src/types').OutcomeStatus;

export interface Summary {
  id: string;
  alert: import('../../../packages/investigator/src/types').Alert;
  startedAt: string;
  status: 'running' | 'done' | 'failed';
  durationMs?: number;
  outcome?: {
    status: OutcomeStatus; headline: string; reasons: string[];
    leading?: { kind: string; title: string; evidence: string[] }; nextChecks?: string[];
    causeConfidence: 'high' | 'medium' | 'low'; fixReadiness: 'verified' | 'unverified' | 'not_attempted';
    confirmed?: string; suspected?: string; legacy: boolean;
  } | null;
  suspectSubject?: string;
  suspectAuthor?: string;
  parent?: string;
  proof?: { label: string; sha: string; passed: boolean }[];
  github?: string | null;
  pr?: { url: string; number: number; branch: string; created: boolean } | null;
  prBlocker?: string | null;
}

export const OUTCOME_LABEL: Record<OutcomeStatus, string> = {
  verified_fix: 'Fix verified',
  cause_confirmed: 'Cause confirmed',
  correlated: 'Likely cause, not proven',
  inconclusive: 'Inconclusive',
};
