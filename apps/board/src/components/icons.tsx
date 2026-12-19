// One icon per meaning, one stroke, three sizes (DESIGN.md section 4). Components import meanings
// from here, never Lucide directly, so a meaning cannot drift to a second icon.
import {
  Activity, ArrowLeft, Check, ChevronRight, CircleCheck, CircleDot, CircleHelp, CircleMinus, CircleX, Copy, Cpu, Database, Download, ExternalLink, FileCode,
  Fingerprint, FlaskConical, FlaskConicalOff, GitCommitHorizontal, GitPullRequestArrow, ListChecks, LoaderCircle, OctagonPause,
  Package, Play, Rocket, Route, ScanSearch, Server, Siren, SlidersHorizontal, TriangleAlert, Gauge, UserRoundSearch, WifiOff, Wrench, X, type LucideIcon,
} from 'lucide-react';
import type { OutcomeStatus } from '../types';

export const SIZE = { s: 14, m: 16, l: 20 } as const;
export const STROKE = 1.75;

export const ICONS = {
  passed: CircleCheck, failed: CircleX, guilty: Fingerprint, running: LoaderCircle, human: UserRoundSearch, stopped: OctagonPause,
  offline: WifiOff, supported: CircleDot, ruledOut: CircleMinus, unknown: CircleHelp, evidenceFor: Check, evidenceAgainst: X,
  commit: GitCommitHorizontal, deploy: Rocket, firstError: TriangleAlert, errorSpike: Activity, alert: Siren,
  reproTest: FlaskConical, fix: Wrench, ciMissed: FlaskConicalOff, checkNext: ListChecks, routing: Route, modelCall: Cpu,
  download: Download, copy: Copy, pr: GitPullRequestArrow, back: ArrowLeft, start: Play, brand: ScanSearch, external: ExternalLink,
  close: X, disclose: ChevronRight,
  // cause types: neutral, smaller than the status mark, never colored
  codeChange: FileCode, configChange: SlidersHorizontal, dependencyChange: Package, inputData: Database, traffic: Gauge, infrastructure: Server,
} satisfies Record<string, LucideIcon>;
export type Meaning = keyof typeof ICONS;

/** A decorative icon (hidden from assistive tech) unless it is given a label. */
export function Icon({ m, size = 's', label, className }: { m: Meaning; size?: keyof typeof SIZE; label?: string; className?: string }) {
  const C = ICONS[m];
  return <C size={SIZE[size]} strokeWidth={STROKE} className={[m === 'running' ? 'spin' : '', className].filter(Boolean).join(' ') || undefined}
    aria-hidden={label ? undefined : true} aria-label={label} role={label ? 'img' : undefined} focusable="false" />;
}

export const KIND_ICON = {
  code_change: 'codeChange', config_change: 'configChange', dependency_change: 'dependencyChange', input_data: 'inputData', traffic_or_data: 'traffic', infrastructure: 'infrastructure',
} as const satisfies Record<string, Meaning>;

/** Tone and icon for a case's state. Inconclusive and correlated are correct results that need a person, not failures. */
export type Tone = 'pass' | 'fail' | 'run' | 'human' | 'neutral';
export function stateLook(status: OutcomeStatus | 'running' | 'stopped' | undefined): { tone: Tone; icon: Meaning } {
  switch (status) {
    case 'running': return { tone: 'run', icon: 'running' };
    case 'verified_fix': return { tone: 'pass', icon: 'passed' };
    case 'cause_confirmed': return { tone: 'fail', icon: 'guilty' };
    case 'correlated': case 'inconclusive': return { tone: 'human', icon: 'human' };
    case 'stopped': return { tone: 'human', icon: 'stopped' };
    default: return { tone: 'neutral', icon: 'unknown' };
  }
}
