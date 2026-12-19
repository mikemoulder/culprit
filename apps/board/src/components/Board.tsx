import {
  Check, X, GitCommitHorizontal, Rocket, Siren, TriangleAlert, Activity, FlaskConical, Minus, Plus,
  CircleHelp, Copy, Download, ScanSearch, Fingerprint, Network, Zap, ArrowLeft, CircleDot, GitPullRequestArrow, LoaderCircle, ExternalLink,
} from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, DiffBlock } from './Code';
import { portrait, initials } from '../people';
import { STEPS, useNow, type BoardState } from '../useInvestigation';
import { activityByStep } from '../../../../packages/investigator/src/activity';
import { OUTCOME_LABEL, type Hypothesis, type RunRole, type Summary, type TestRun, type TimelineItem } from '../types';

const ICON = { size: 14, strokeWidth: 1.5 } as const;

function fmtElapsed(ms: number) {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
const short = (sha?: string) => sha?.slice(0, 7) ?? '';

function Face({ name, size = 23 }: { name?: string; size?: number }) {
  const src = portrait(name);
  return src
    ? <img src={src} alt={name} width={size} height={size} />
    : <span className="mono" style={{ fontSize: 9 }}>{initials(name)}</span>;
}

// ── header ─────────────────────────────────────────────────────────────────
function Topbar({ s, onBack }: { s: BoardState; onBack: () => void }) {
  const running = !s.report && !s.ended;
  const now = useNow(running);
  const started = s.meta ? Date.parse(s.meta.startedAt) : now;
  const elapsed = s.report ? s.report.durationMs : s.ended ? s.lastAt : now - started;
  const o = s.report?.outcome;
  return (
    <header className="topbar">
      <button className="btn" onClick={onBack} aria-label="All incidents"><ArrowLeft {...ICON} /></button>
      <div className="wordmark"><ScanSearch size={18} strokeWidth={1.6} /> Culprit</div>
      <div className="crumbs"><span>/</span><b>{s.meta?.alert.service ?? '…'}</b><span>/</span><b>{s.meta?.alert.env ?? ''}</b></div>
      <div className="incident-title">{s.meta?.alert.title ?? 'Loading incident'}</div>
      <div className="spacer" />
      <div className="live">
        {running ? <><span className="dot pulse" /> Investigating</> : o ? <><span className={`dot ${o.confirmedSha ? '' : 'hollow'}`} /> {OUTCOME_LABEL[o.status]}</> : <><span className="dot hollow" /> Stopped</>}
      </div>
      <div className="timer-label">{running ? 'Elapsed' : o?.status === 'verified_fix' ? 'Time to verified fix' : 'Investigation time'}</div>
      <div className="timer" aria-live="off">{fmtElapsed(elapsed)}</div>
    </header>
  );
}

// ── verdict band ───────────────────────────────────────────────────────────
const RUNNING_TEXT: Record<string, string> = {
  gather: 'Reading logs, deploys and git history',
  timeline: 'Ordering deploys, commits and the first errors',
  hypotheses: 'Asking what could explain this failure',
  check: 'Testing each explanation against the evidence',
  reproduce: 'Writing a test that must fail on the suspect and pass on its parent',
  bisect: 'Running the repro test commit by commit to find the first failure',
  fix: 'Running a candidate fix against the repro test and the full suite',
  report: 'Writing the root cause',
};
function Band({ s, summary }: { s: BoardState; summary?: Summary }) {
  const [copied, setCopied] = useState(false);
  const [pr, setPr] = useState<{ busy: boolean; url?: string; number?: number; error?: string }>({ busy: false });
  const prUrl = pr.url ?? summary?.pr?.url;
  const prNumber = pr.number ?? summary?.pr?.number;
  const openPr = async () => {
    setPr({ busy: true });
    try {
      const res = await fetch(`/api/investigations/${r!.alertId}/pr`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `Server replied ${res.status}`);
      setPr({ busy: false, url: body.url, number: body.number });
    } catch (e) {
      setPr({ busy: false, error: (e as Error).message });
    }
  };
  const r = s.report;
  if (!r) {
    const current = [...STEPS].reverse().find((st) => s.steps[st.id]) ?? STEPS[0];
    const cur = s.steps[current.id];
    const failed = s.ended?.status === 'failed';
    return (
      <section className="band" aria-label="Progress">
        <div className="progress">
          <div className="progress-head">
            <div className="progress-now">{failed ? 'Investigation stopped' : `${current.label}`}</div>
            <div className="progress-detail">{failed ? s.ended?.error : cur?.status === 'running' ? RUNNING_TEXT[current.id] : cur?.detail ?? RUNNING_TEXT.gather}</div>
          </div>
          <div className="track">
            {STEPS.map((st) => (
              <div key={st.id} className={`seg ${s.steps[st.id]?.status ?? 'pending'}`}>
                <div className="seg-bar" />
                <div className="seg-label">{st.label}</div>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }
  // The evidence bundle: postmortem, manifest, proof run outputs, repro test, patch and verify.sh.
  const download = () => {
    Object.assign(document.createElement('a'), { href: `/api/investigations/${encodeURIComponent(r.alertId)}/bundle`, download: `culprit-${r.alertId}.tar.gz` }).click();
  };
  const copyPatch = async () => {
    if (!r.fix) return;
    await navigator.clipboard.writeText(r.fix.diff);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };
  const failing = s.signatures[0];
  const o = r.outcome;
  const confirmed = Boolean(o.confirmedSha);
  const sha = o.confirmedSha ?? o.suspectedSha;
  const verified = o.fixReadiness === 'verified';
  return (
    <section className="band" aria-label="Verdict">
      <div className="verdict">
        <div className="verdict-face">
          {confirmed && r.suspectAuthor && portrait(r.suspectAuthor) ? <img src={portrait(r.suspectAuthor)!} alt={r.suspectAuthor} /> : <div className="rail-dot" style={{ width: 72, height: 72 }}><GitCommitHorizontal size={24} strokeWidth={1.5} /></div>}
          {confirmed && <span className="badge"><Fingerprint size={14} strokeWidth={1.8} /></span>}
        </div>
        <div>
          <div className="verdict-kicker">
            <span className={`confidence ${confirmed ? o.causeConfidence : 'low'}`}>{confirmed && <Check size={13} strokeWidth={2.2} />}{OUTCOME_LABEL[o.status]}</span>
            {sha && <span className="stat-inline">cause confidence <strong>{o.causeConfidence}</strong></span>}
            {r.suspectAuthor && sha && <span className="stat-inline">{confirmed ? 'by' : 'suspect by'} <strong>{r.suspectAuthor}</strong></span>}
            {failing && <span className="stat-inline"><strong className="mono">{failing.count}</strong> failed requests</span>}
            <span className="stat-inline"><strong className="mono">{(r.durationMs / 1000).toFixed(1)}s</strong> {verified ? 'to verified fix' : 'investigation'}</span>
          </div>
          <h1 className="verdict-title">
            {sha && !confirmed && 'Suspected: '}
            {sha && <span className="sha">{short(sha)}</span>}
            {sha ? r.suspectSubject : 'No cause confirmed'}
          </h1>
          <p className="verdict-cause">{r.rootCause}</p>
          <ul className="verdict-reasons" aria-label="Why">
            {o.reasons.map((x, i) => <li key={i}>{x}</li>)}
          </ul>
          {r.ciGap ? (
            <div className="verdict-next">
              <h3>Why CI missed it</h3>
              <ul>
                <li>{[r.ciGap.suite ? `The existing suite ${r.ciGap.suite.passed ? 'passed' : 'failed'} on the failing deploy${r.ciGap.suite.tests != null ? ` (${r.ciGap.suite.tests} tests)` : ''}.` : '', r.ciGap.closest ? `Closest test: ${r.ciGap.closest.path}, which imports ${r.ciGap.closest.imports.join(', ')}.` : 'No existing test imports the changed files or the failing stack.'].filter(Boolean).join(' ')}</li>
                {r.ciGap.allowances.map((a, i) => <li key={i}><span className="mono">{a.file}:{a.line}</span> {a.note}: <code>{a.code.slice(0, 120)}</code></li>)}
              </ul>
            </div>
          ) : null}
          {o.nextChecks?.length ? (
            <div className="verdict-next">
              <h3>Check next</h3>
              <ol>{o.nextChecks.map((x, i) => <li key={i}>{x}</li>)}</ol>
            </div>
          ) : null}
        </div>
        <div className="verdict-side">
          <div className="verdict-actions">
            <button className="btn lg" onClick={download} aria-label="Download evidence bundle" title="Download evidence bundle: postmortem, manifest, proof runs, patch and verify.sh"><Download {...ICON} /></button>
            <button className="btn lg" onClick={copyPatch} disabled={!verified}>
              {copied ? <><Check {...ICON} /> Copied</> : <><Copy {...ICON} /> Copy patch</>}
            </button>
            {prUrl ? (
              <a className="btn lg primary" href={prUrl} target="_blank" rel="noreferrer"><GitPullRequestArrow {...ICON} /> View PR #{prNumber} <ExternalLink size={12} strokeWidth={1.5} /></a>
            ) : (
              <button className="btn lg primary" onClick={openPr} disabled={!verified || pr.busy || Boolean(summary?.prBlocker)} title={summary?.prBlocker ?? undefined}>
                {pr.busy ? <><LoaderCircle {...ICON} className="spin" /> Opening PR</> : <><GitPullRequestArrow {...ICON} /> Open fix PR</>}
              </button>
            )}
          </div>
          {(pr.error || (summary?.prBlocker && verified)) && <p className="verdict-note">{pr.error ?? summary?.prBlocker}</p>}
          {prUrl && <p className="verdict-note">Branch pushed to {summary?.github}. Nothing is merged until you review it.</p>}
        </div>
      </div>
    </section>
  );
}

// ── timeline ───────────────────────────────────────────────────────────────
const TL_ICON: Record<TimelineItem['kind'], typeof Rocket> = {
  commit: GitCommitHorizontal, deploy: Rocket, first_error: TriangleAlert, error_spike: Activity, alert: Siren,
};

function Timeline({ s }: { s: BoardState }) {
  const guilty = s.report?.outcome.confirmedSha;
  return (
    <section className="col" aria-label="Timeline">
      <div className="col-head"><h2>Timeline</h2><span className="count">{s.timeline.length ? `${s.timeline.length} events` : ''}</span></div>
      <div className="col-body">
        {s.timeline.length === 0 ? <Skeleton rows={5} /> : (
          <ol className="tl">
            {s.timeline.map((t, i) => {
              const Icon = TL_ICON[t.kind];
              const isGuilty = t.kind === 'commit' && t.ref === guilty;
              return (
                <li key={i} className={`tl-item enter ${t.kind === 'alert' ? 'alert' : ''} ${isGuilty ? 'guilty' : ''}`} style={{ animationDelay: `${i * 60}ms` }}>
                  <div className="tl-node">{t.kind === 'commit' && t.author ? <Face name={t.author} /> : <Icon size={12} strokeWidth={1.6} />}</div>
                  <div>
                    <div className="tl-time">{clock(t.ts)}</div>
                    <div className="tl-title">
                      {t.kind === 'commit' && <span className="sha">{t.title.split(' ')[0]}</span>}
                      {t.kind === 'commit' ? t.title.split(' ').slice(1).join(' ') : t.title}
                    </div>
                    {t.author && <div className="tl-sub">{t.author}{isGuilty ? ' · guilty commit' : ''}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}

// ── hypotheses ─────────────────────────────────────────────────────────────
const KIND_LABEL: Record<Hypothesis['kind'], string> = {
  code_change: 'Code change', config_change: 'Config change', dependency_change: 'Dependency change', traffic_or_data: 'Traffic volume', input_data: 'Input data · contributing condition', infrastructure: 'Infrastructure',
};
const STATUS_LABEL = { open: 'Checking', supported: 'Supported', eliminated: 'Ruled out', confirmed: 'Proven', unknown: 'Unknown' } as const;

function Hypotheses({ s }: { s: BoardState }) {
  const order = { confirmed: 0, supported: 1, open: 2, unknown: 3, eliminated: 4 } as const;
  const list = [...s.hypotheses].sort((a, b) => order[a.status] - order[b.status]);
  const eliminated = s.hypotheses.filter((h) => h.status === 'eliminated').length;
  return (
    <section className="col" aria-label="Hypotheses">
      <div className="col-head">
        <h2>Possible causes</h2>
        {s.hypotheses.length > 0 && <span className="count">{eliminated} of {s.hypotheses.length} ruled out by evidence</span>}
      </div>
      <div className="col-body">
        {list.length === 0 ? <Skeleton rows={4} /> : list.map((h) => (
          <article key={h.id} className={`hyp enter ${h.status}`}>
            <div className="hyp-head">
              <div className="hyp-mark">
                {h.status === 'confirmed' ? <Check size={12} strokeWidth={2.2} /> : h.status === 'eliminated' ? <X size={12} strokeWidth={1.8} /> : h.status === 'supported' ? <CircleDot size={12} strokeWidth={1.8} /> : null}
              </div>
              <div>
                <div className="hyp-kind">{KIND_LABEL[h.kind]}{h.suspectSha ? <span className="mono"> · {short(h.suspectSha)}</span> : null}</div>
                <div className="hyp-title">{h.title}</div>
                {h.proposals?.length ? <div className="hyp-proposals" title="The model's wording for ideas filed under this check. The status applies to the line above, not to these.">Proposed as {h.proposals.map((p) => `“${p}”`).join(', ')} · not judged</div> : null}
              </div>
              <div className="hyp-status">{STATUS_LABEL[h.status]}</div>
            </div>
            {h.evidence.length > 0 && (
              <ul className="hyp-ev">
                {h.evidence.map((e, i) => (
                  <li key={i} className={e.unknown ? 'unknown' : e.supports ? 'for' : 'against'}>
                    {e.unknown ? <CircleHelp size={12} strokeWidth={1.8} aria-label="Unknown" /> : e.supports ? <Plus size={12} strokeWidth={1.8} /> : <Minus size={12} strokeWidth={1.8} />}
                    <span>{e.summary}</span>
                  </li>
                ))}
              </ul>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}

// ── proof ──────────────────────────────────────────────────────────────────
/** The latest run for a role. Reports saved before roles existed are matched by label. */
function findRun(runs: TestRun[], role: RunRole, legacyLabel: string) { return runs.filter((r) => (r.role ? r.role === role : r.label === legacyLabel)).at(-1); }

function RailNode({ role, sha, run, face, expectFail }: { role: string; sha?: string; run?: TestRun; face?: string; expectFail?: boolean }) {
  const state = !run ? 'wait' : run.passed ? 'pass' : 'fail';
  return (
    <div className={`rail-node ${state}`}>
      <div className="rail-dot">{face && portrait(face) ? <Face name={face} size={40} /> : run ? (run.passed ? <Check size={16} strokeWidth={1.8} /> : <X size={16} strokeWidth={1.8} />) : <GitCommitHorizontal size={16} strokeWidth={1.5} />}</div>
      <div className="rail-sha">{sha ? short(sha) : '·······'}</div>
      <div className="rail-role">{role}</div>
      <span className={`chip ${state}`}>{state === 'wait' ? (expectFail ? 'Should fail' : 'Should pass') : state === 'pass' ? <><Check size={11} strokeWidth={2} /> Passes</> : <><X size={11} strokeWidth={2} /> Fails</>}</span>
    </div>
  );
}

function Proof({ s }: { s: BoardState }) {
  const suspectRun = findRun(s.runs, 'suspect', 'repro on suspect');
  const parentRun = findRun(s.runs, 'parent', 'repro on parent');
  // Only clean-checkout runs count for the fix; older reports had none, so their rail stays empty here.
  const fixRun = s.runs.filter((r) => r.role === 'clean_repro').at(-1);
  const suiteRun = s.runs.filter((r) => r.role === 'clean_suite').at(-1);
  const o = s.report?.outcome;
  const verified = o?.fixReadiness === 'verified';
  const suspectAuthor = s.report?.suspectAuthor ?? s.timeline.find((t) => t.kind === 'commit' && t.ref === suspectRun?.sha)?.author;
  const reproStep = s.steps.reproduce?.status;
  const testSection = (
    <>
      <div className="section-title"><FlaskConical {...ICON} /><h3>Reproducing test</h3></div>
      {s.repro ? <CodeBlock code={s.repro} /> : (
        <div className="placeholder">{reproStep === 'running' ? 'Writing a test that must fail on the suspect and pass on its parent'
          : (s.report || s.ended) && (reproStep === 'done' || reproStep === 'skipped') ? (s.runs.length === 0 ? 'No test was written: the evidence ruled out every commit in the deploy before a reproduction was needed. See the verdict.' : 'Not reproduced: no candidate test failed on the suspect and passed on its parent. Culprit reports what the evidence supports.')
          : s.runs.some((r) => !r.passed) ? 'Failure reproduced. Narrowing it down to one commit before showing the test.'
          : 'Waiting for a suspect commit'}</div>
      )}
    </>
  );
  const fixSection = (
    <>
      <div className="section-title"><GitCommitHorizontal {...ICON} /><h3>{verified ? 'Verified fix' : 'Fix'}</h3>{verified && <span className="section-note"><Check size={12} strokeWidth={2} /> Passes the repro test and the full suite on a clean checkout</span>}</div>
      {s.diff && verified ? <DiffBlock diff={s.diff} /> : <div className="placeholder">{
        s.steps.fix?.status === 'running' ? 'Generating a fix, then re-running it on a clean checkout against the repro test and the full suite'
          : o?.status === 'cause_confirmed' ? `No fix passed verification. ${o.reasons.at(-1)} Roll back the deploy.`
          : o ? `No fix: no commit is confirmed as the cause${o.leading ? ', so there is nothing to fix in the code' : ''}.`
          : 'Appears once the cause is confirmed'}</div>}
    </>
  );
  return (
    <section className="col" aria-label="Proof">
      <div className="col-head"><h2>Proof</h2><span className="count">{s.runs.length ? `${s.runs.length} test runs, each in its own checkout` : ''}</span></div>
      <div className="col-body">
        <div className="rail" aria-label="Reproduction across commits">
          <RailNode role="Parent" sha={parentRun?.sha ?? s.report?.parentSha} run={parentRun} />
          <RailNode role={o?.confirmedSha ? 'Guilty commit' : 'Suspect'} sha={suspectRun?.sha ?? o?.suspectedSha} run={suspectRun} face={suspectRun && !suspectRun.passed ? suspectAuthor : undefined} expectFail />
          <RailNode role="With fix" sha={fixRun?.sha} run={fixRun && suiteRun ? { ...fixRun, passed: fixRun.passed && suiteRun.passed } : fixRun} />
        </div>

        {s.runs.length > 0 && (
          <ul className="runs">
            {s.runs.map((r, i) => (
              <li key={i} className="enter">
                <span className={`chip ${r.passed ? 'pass' : 'fail'}`}>{r.passed ? <><Check size={11} strokeWidth={2} /> Pass</> : <><X size={11} strokeWidth={2} /> Fail</>}</span>
                <span>{r.label.replace(/^repro/, 'Repro test').replace(/^full suite/, 'Full existing suite')} <span className="sha">@{short(r.sha)}</span></span>
                <span className="mono faint">{r.durationMs}ms</span>
              </li>
            ))}
          </ul>
        )}

        {/* Once a verified fix exists it is the payoff, so it moves above the test. */}
        {s.diff && verified ? <>{fixSection}{testSection}</> : <>{testSection}{fixSection}</>}
      </div>
    </section>
  );
}

// ── model routing strip ────────────────────────────────────────────────────
function ActivityPanel({ s, onClose }: { s: BoardState; onClose: () => void }) {
  const rows = activityByStep(s.calls, s.runs, s.stepTimes);
  const sec = (ms?: number) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)}s`);
  return (
    <section className="activity" aria-label="Model activity per step">
      <div className="activity-head">
        <h3>Model activity per step</h3>
        <button className="btn" onClick={onClose} aria-label="Close model activity"><X {...ICON} /></button>
      </div>
      <table>
        <thead><tr><th>Step</th><th>Served model</th><th>Calls</th><th>Retries</th><th>Hedges</th><th>Model time</th><th>Tokens in / out</th><th>Test runs</th><th>Test time</th><th>Step wall time</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.step} className={r.step === 'total' ? 'total' : undefined}>
              <td>{r.step}</td><td className="mono">{r.models.join(', ') || '–'}</td><td>{r.calls}</td><td>{r.retries}</td><td>{r.hedges}</td>
              <td className="mono">{sec(r.modelMs)}</td><td className="mono">{r.tokensIn.toLocaleString()} / {r.tokensOut.toLocaleString()}</td>
              <td>{r.testRuns}</td><td className="mono">{sec(r.testMs)}</td><td className="mono">{r.step === 'total' ? sec(s.report?.durationMs) : sec(r.wallMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="activity-note">Model and test time are sums of individual calls and runs. Hedged lanes and parallel test runs overlap, so they can exceed a step's wall time. Retries are re-asks after a cut-off reply; hedges are second lanes started when the first was slow.</p>
    </section>
  );
}

function Strip({ s }: { s: BoardState }) {
  const [open, setOpen] = useState(false);
  const byModel = s.calls.reduce<Record<string, number>>((m, c) => ((m[c.servedModel] = (m[c.servedModel] ?? 0) + 1), m), {});
  const tokens = s.calls.reduce((n, c) => n + (c.completionTokens ?? 0), 0);
  return (
    <footer className="strip" aria-label="Model routing">
      {open && <ActivityPanel s={s} onClose={() => setOpen(false)} />}
      <button className="strip-title" onClick={() => setOpen(!open)} aria-expanded={open} title="Show model activity per step"><Network {...ICON} /> Nexus Auto routing</button>
      <div className="calls">
        {s.calls.length === 0 && <span>Each step is routed to the model that fits it. Served models appear here.</span>}
        {[...s.calls].reverse().map((c, i) => (
          <span className="call" key={s.calls.length - i}>
            <Zap size={12} strokeWidth={1.6} /> {c.purpose.replace(/\s*\(.*\)$/, '')} <b>{c.servedModel}</b> <span className="mono">{(c.ms / 1000).toFixed(1)}s</span>
          </span>
        ))}
      </div>
      <div className="totals">
        {Object.entries(byModel).map(([m, n]) => <span key={m}><span className="mono">{n}×</span> {m.replace(/-1214/, '')}</span>)}
        {tokens > 0 && <span><span className="mono">{tokens.toLocaleString()}</span> tokens</span>}
      </div>
    </footer>
  );
}

function Skeleton({ rows }: { rows: number }) {
  return <div aria-hidden>{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - ((i * 17) % 40)}%` }} />)}</div>;
}

export function Board({ s, summary, onBack }: { s: BoardState; summary?: Summary; onBack: () => void }) {
  return (
    <div className="app">
      <Topbar s={s} onBack={onBack} />
      <Band s={s} summary={summary} />
      <main className="main">
        <Timeline s={s} />
        <Hypotheses s={s} />
        <Proof s={s} />
      </main>
      <Strip s={s} />
    </div>
  );
}
