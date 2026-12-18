export type {
  Alert, ErrorSignature, Hypothesis, Evidence, InvestigationEvent, LlmCall, Report, TestRun, TimelineItem,
} from '../../../packages/investigator/src/types';

export interface Summary {
  id: string;
  alert: import('../../../packages/investigator/src/types').Alert;
  startedAt: string;
  status: 'running' | 'done' | 'failed';
  confidence?: 'high' | 'medium' | 'low';
  guilty?: string;
  durationMs?: number;
  github?: string | null;
  guiltySubject?: string;
  guiltyAuthor?: string;
  parent?: string;
  fixVerified?: boolean;
  pr?: { url: string; number: number; branch: string; created: boolean } | null;
  prBlocker?: string | null;
}
