import { useEffect, useState } from 'react';
import { CodeBlock, DiffBlock } from './Code';
import { Icon, KIND_ICON, stateLook, type Meaning, type Tone } from './icons';
import { portrait, initials } from '../people';
import { STEPS, useNow, type BoardState } from '../useInvestigation';
import { activityByStep } from '../../../../packages/investigator/src/activity';
import { OUTCOME_LABEL, type Hypothesis, type RunRole, type Summary, type TestRun, type TimelineItem } from '../types';

function fmtElapsed(ms: number) {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
const short = (sha?: string) => sha?.slice(0, 7) ?? '';
const secs = (ms?: number) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);

function Face({ name, size }: { name?: string; size: number }) {
  const src = portrait(name);
  return src ? <img src={src} alt={name ?? ''} width={size} height={size} /> : <span className="initials" aria-label={name}>{initials(name)}</span>;
}

/** The first failing test in TAP output, as recorded: its name, error type and message. */
function firstFailure(out: string): { test: string; name?: string; message?: string } | null {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => /^\s*not ok \d+/.test(l));
  if (at < 0) return null;
  const test = lines[at].replace(/^\s*not ok \d+\s*-?\s*/, '').replace(/\s*#.*$/, '').trim();
  let name: string | undefined, message: string | undefined;
  for (let j = at + 1; j < Math.min(lines.length, at + 40); j++) {
    const l = lines[j];
    if (/^\s*(not )?ok \d+/.test(l)) break;
    const e = l.match(/^\s*error:\s*(?:(['"])(.*)\1\s*$|(\|-?|>-?)\s*$|(.+)$)/);
    if (e && message === undefined) message = e[2] ?? (e[3] ? lines[j + 1]?.trim() : e[4]?.trim());
    const n = l.match(/^\s*name:\s*'?([A-Za-z_$][\w$]*)'?\s*$/);
    if (n && !name) name = n[1];
  }
  return { test, name, message };
}

/** A disclosure with one Lucide chevron that turns when opened. */
function Disclosure({ label, open, className, children }: { label: string; open?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <details className={`disclosure ${className ?? ''}`} open={open}>
      <summary><Icon m="disclose" className="chev" />{label}</summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}

/** The server's reason a PR cannot be opened, in words a user acts on. */
function prNote(blocker: string) {
  if (/no GitHub remote/i.test(blocker)) return 'Connect a GitHub remote named origin to open a pull request.';
  if (/No GitHub token/i.test(blocker)) return 'Sign in to GitHub (set GITHUB_TOKEN or run gh auth login) to open a pull request.';
  return blocker;
}

function caseState(s: BoardState): { key: Parameters<typeof stateLook>[0]; label: string } {
  if (s.report) return { key: s.report.outcome.status, label: OUTCOME_LABEL[s.report.outcome.status] };
  if (s.ended) return { key: 'stopped', label: 'Stopped' };
  return { key: 'running', label: 'Investigating' };
}

// ── header ─────────────────────────────────────────────────────────────────
function Topbar({ s, onBack }: { s: BoardState; onBack: () => void }) {
  const running = !s.report && !s.ended;
  const now = useNow(running);
  const started = s.meta ? Date.parse(s.meta.startedAt) : now;
  const elapsed = s.report ? s.report.durationMs : s.ended ? s.lastAt : now - started;
  const st = caseState(s);
  const look = stateLook(st.key);
  return (
    <header className="topbar">
      <button className="btn icon" onClick={onBack} aria-label="All incidents" title="All incidents"><Icon m="back" /></button>
      <div className="wordmark"><Icon m="brand" size="m" /> Culprit</div>
      <div className="crumbs"><span>/</span><b>{s.meta?.alert.service ?? '…'}</b><span>/</span><b>{s.meta?.alert.env ?? ''}</b></div>
      <div className="incident-title" title={s.meta?.alert.title}>{s.meta?.alert.title ?? 'Loading incident'}</div>
      <div className="spacer" />
      <div className={`live tone-${look.tone} ${running ? '' : 'settled'}`}><Icon m={look.icon} /> {st.label}</div>
      <div className="timer-label">{running ? 'Elapsed' : s.report?.outcome.status === 'verified_fix' ? 'Time to verified fix' : 'Investigation time'}</div>
      <div className="timer" aria-live="off">{fmtElapsed(elapsed)}</div>
    </header>
  );
}

// ── verdict, or progress while running ─────────────────────────────────────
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

function Progress({ s }: { s: BoardState }) {
  const current = [...STEPS].reverse().find((st) => s.steps[st.id]) ?? STEPS[0];
  const cur = s.steps[current.id];
  return (
    <section className="verdict running" aria-label="Progress">
      <div className="progress-head">
        <span className="verdict-mark tone-run"><Icon m="running" size="l" /></span>
        <div>
          <h1 className="progress-now">{current.label}</h1>
          <p className="progress-detail" aria-live="polite">{cur?.status === 'running' ? RUNNING_TEXT[current.id] : cur?.detail ?? RUNNING_TEXT.gather}</p>
        </div>
      </div>
      <ol className="track" aria-label="Steps">
        {STEPS.map((st) => {
          const status = s.steps[st.id]?.status ?? 'pending';
          return (
            <li key={st.id} className={`seg ${status}`}>
              <div className="seg-bar" />
              <div className="seg-label">{st.label}<span className="sr-only"> ({status})</span></div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Stopped({ s }: { s: BoardState }) {
  const failedStep = STEPS.find((st) => s.steps[st.id]?.status === 'failed');
  return (
    <section className="verdict" aria-label="Verdict">
      <div className="verdict-top">
        <span className="verdict-mark tone-human"><Icon m="stopped" size="l" /></span>
        <div className="verdict-main">
          <p className="verdict-state tone-human"><Icon m="stopped" /> Stopped</p>
          <h1 className="verdict-title">{failedStep ? `Stopped during ${failedStep.label.toLowerCase()}` : 'The investigation stopped before an outcome'}</h1>
          <p className="verdict-cause">{s.ended?.error || 'No reason was recorded.'}</p>
          <p className="verdict-note left">What it established before stopping is shown below. Nothing here is a verdict.</p>
        </div>
      </div>
    </section>
  );
}

function Verdict({ s, summary }: { s: BoardState; summary?: Summary }) {
  const [copied, setCopied] = useState(false);
  const [pr, setPr] = useState<{ busy: boolean; url?: string; number?: number; error?: string }>({ busy: false });
  const r = s.report!;
  const o = r.outcome;
  const prUrl = pr.url ?? summary?.pr?.url;
  const prNumber = pr.number ?? summary?.pr?.number;
  const confirmed = Boolean(o.confirmedSha);
  const sha = o.confirmedSha ?? o.suspectedSha;
  const verified = o.fixReadiness === 'verified';
  const look = stateLook(o.status);
  const failing = s.signatures[0];
  const blocker = pr.url ? null : summary?.prBlocker ?? null;
  const openPr = async () => {
    setPr({ busy: true });
    try {
      const res = await fetch(`/api/investigations/${r.alertId}/pr`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `Server replied ${res.status}`);
      setPr({ busy: false, url: body.url, number: body.number });
    } catch (e) {
      setPr({ busy: false, error: (e as Error).message });
    }
  };
  const download = () => {
    Object.assign(document.createElement('a'), { href: `/api/investigations/${encodeURIComponent(r.alertId)}/bundle`, download: `culprit-${r.alertId}.tar.gz` }).click();
  };
  const copyPatch = async () => {
    if (!r.fix) return;
    await navigator.clipboard.writeText(r.fix.diff);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };
  return (
    <section className="verdict arrive" aria-label="Verdict">
      <div className="verdict-top">
        <div className="verdict-face">
          {confirmed && portrait(r.suspectAuthor)
            ? <><img src={portrait(r.suspectAuthor)!} alt={r.suspectAuthor} /><span className="badge tone-fail"><Icon m="guilty" label="Guilty commit" /></span></>
            : <span className={`verdict-mark tone-${look.tone}`}><Icon m={look.icon} size="l" /></span>}
        </div>
        <div className="verdict-main">
          <p className="verdict-facts">
            <span className={`verdict-state tone-${look.tone}`}><Icon m={look.icon} /> {OUTCOME_LABEL[o.status]}</span>
            {r.suspectAuthor && sha && <span>{confirmed ? 'commit by' : 'suspect commit by'} <strong>{r.suspectAuthor}</strong></span>}
            {sha && <span>cause confidence <strong>{o.causeConfidence}</strong></span>}
            {failing && <span><strong className="mono">{failing.count}</strong> failed requests</span>}
            <span><strong className="mono">{secs(r.durationMs)}</strong> {verified ? 'to verified fix' : 'investigation'}</span>
          </p>
          <h1 className="verdict-title">
            {sha && !confirmed && <span className="muted">Suspected: </span>}
            {sha && <span className={`sha ${confirmed ? '' : 'suspected'}`}>{short(sha)}</span>}
            {sha ? r.suspectSubject : 'No cause confirmed'}
          </h1>
          <p className="verdict-lead">{sha ? o.headline : <>{o.reasons[0]}{o.leading && <> Leading explanation, not proven: {o.leading.title.charAt(0).toLowerCase() + o.leading.title.slice(1)}.</>}</>}</p>
          {o.nextChecks?.length ? (
            <div className="next">
              <h2><Icon m="checkNext" size="m" /> Check next</h2>
              <ol>{o.nextChecks.map((x, i) => <li key={i}>{x}</li>)}</ol>
            </div>
          ) : null}
        </div>
        <div className="verdict-side">
          <div className="verdict-actions">
            {verified && (prUrl ? (
              <a className="btn lg primary" href={prUrl} target="_blank" rel="noreferrer"><Icon m="pr" /> View PR #{prNumber} <Icon m="external" /></a>
            ) : !blocker ? (
              <button className="btn lg primary" onClick={openPr} disabled={pr.busy}><Icon m={pr.busy ? 'running' : 'pr'} /> {pr.busy ? 'Opening PR' : 'Open fix PR'}</button>
            ) : null)}
            {verified && (
              <button className={`btn lg ${blocker && !prUrl ? 'primary' : ''}`} onClick={copyPatch} aria-live="polite">
                <Icon m={copied ? 'evidenceFor' : 'copy'} /> {copied ? 'Copied' : 'Copy patch'}
              </button>
            )}
            <button className="btn lg" onClick={download} title="Postmortem, manifest, every proof run, the patch and verify.sh"><Icon m="download" /> Download case file</button>
            {verified && blocker && !prUrl && (
              <button className="btn lg quiet" disabled aria-describedby="pr-note"><Icon m="pr" /> Open fix PR</button>
            )}
          </div>
          {pr.error && <p className="verdict-note" role="alert">{pr.error}</p>}
          {verified && blocker && !prUrl && <p className="verdict-note" id="pr-note">{prNote(blocker)}</p>}
          {prUrl && <p className="verdict-note">Branch pushed to {summary?.github}. Nothing is merged until you review it.</p>}
          <div className="disclosures">
            <Disclosure label="Why Culprit says this" open={!confirmed && !o.nextChecks?.length}>
              <ul>{o.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </Disclosure>
            <Disclosure label={r.rootCauseDeterministic ? 'Summary' : "Model's summary"}>
              <p>{r.rootCause}</p>
              <p className="faint">{r.rootCauseDeterministic ? 'Written from the recorded facts; the model was unavailable.' : 'Written by the model from the recorded facts. The outcome above is what Culprit proved; this text is phrasing, not proof.'}</p>
            </Disclosure>
          </div>
        </div>
      </div>
    </section>
  );
}

// ── proof ──────────────────────────────────────────────────────────────────
/** The latest run for a role. Reports saved before roles existed are matched by label. */
function findRun(runs: TestRun[], role: RunRole, legacyLabel: string) { return runs.filter((r) => (r.role ? r.role === role : r.label === legacyLabel)).at(-1); }

type NodeState = 'wait' | 'waiting' | 'pass' | 'fail' | 'skipped';
function RailNode({ role, sha, state, face, expect }: { role: string; sha?: string; state: NodeState; face?: string; expect: 'pass' | 'fail' }) {
  // The events say when a run has finished, not when one starts, so there is no "running" here:
  // until a result lands the node waits, and the step header says what is happening.
  const word = state === 'pass' ? 'Passes' : state === 'fail' ? 'Fails' : state === 'waiting' ? 'Waiting for the test' : state === 'skipped' ? 'Not run' : expect === 'fail' ? 'Should fail' : 'Should pass';
  const icon: Meaning = state === 'pass' ? 'passed' : state === 'fail' ? 'failed' : 'commit';
  const tone: Tone = state === 'pass' ? 'pass' : state === 'fail' ? 'fail' : 'neutral';
  return (
    <li className={`rail-node ${state}`}>
      <div className="rail-dot" key={state}>{face && state === 'fail' && portrait(face) ? <Face name={face} size={44} /> : <Icon m={icon} size="l" />}</div>
      <div className="rail-role">{sha && <span className="rail-sha mono">{short(sha)}</span>}{role}</div>
      <span className={`chip tone-${tone} ${state}`}>{state === 'pass' || state === 'fail' ? <Icon m={icon} /> : null}{word}</span>
    </li>
  );
}

function runLabel(r: TestRun) { return r.label.replace(/^repro/, 'Repro test').replace(/^full suite/, 'Full existing suite'); }

function Proof({ s }: { s: BoardState }) {
  const suspectRun = findRun(s.runs, 'suspect', 'repro on suspect');
  const parentRun = findRun(s.runs, 'parent', 'repro on parent');
  // Only clean-checkout runs count for the fix; older reports had none, so their rail stays empty here.
  const fixRun = s.runs.filter((r) => r.role === 'clean_repro').at(-1);
  const suiteRun = s.runs.filter((r) => r.role === 'clean_suite').at(-1);
  const o = s.report?.outcome;
  const done = Boolean(s.report || s.ended);
  const reproStep = s.steps.reproduce?.status, fixStep = s.steps.fix?.status;
  const suspectAuthor = s.report?.suspectAuthor ?? s.timeline.find((t) => t.kind === 'commit' && t.ref === suspectRun?.sha)?.author;
  const node = (run: TestRun | undefined, step?: string): NodeState => run ? (run.passed ? 'pass' : 'fail') : step === 'running' ? 'waiting' : done ? 'skipped' : 'wait';
  const fixState = fixRun && suiteRun ? (fixRun.passed && suiteRun.passed ? 'pass' : 'fail') : node(fixRun, fixStep);
  const failure = suspectRun && !suspectRun.passed ? firstFailure(suspectRun.output) : null;
  const noRuns = done && s.runs.length === 0;
  return (
    <section className="block o-proof" aria-labelledby="proof-h">
      <div className="block-head"><h2 id="proof-h">Proof</h2><span className="count">{s.runs.length ? `${s.runs.length} test runs, each in its own checkout` : ''}</span></div>
      {noRuns ? (
        <p className="placeholder">{!s.report ? 'No test ran before the investigation stopped.'
          : o?.status === 'correlated' ? 'Not reproduced: no candidate test failed on the suspect and passed on its parent, so the suspect is not proven.'
            : !o?.confirmedSha ? 'No test was run: the evidence ruled out every commit in the deploy before a reproduction was needed. See the verdict.'
              : 'No test ran before the investigation ended.'}</p>
      ) : (
        <>
          <ol className="rail" aria-label="Repro test across commits">
            <RailNode role="Parent" sha={parentRun?.sha ?? s.report?.parentSha} state={node(parentRun, reproStep)} expect="pass" />
            <RailNode role={o?.confirmedSha ? 'Guilty commit' : 'Suspect'} sha={suspectRun?.sha ?? o?.suspectedSha} state={node(suspectRun, reproStep)} face={suspectAuthor} expect="fail" />
            <RailNode role="With fix" sha={fixRun?.sha} state={fixState} expect="pass" />
          </ol>
          {failure && (
            <p className="assertion">
              <Icon m="failed" className="tone-fail" />
              <span>On <span className="sha">{short(suspectRun!.sha)}</span>, “{failure.test}” fails{failure.name ? <> with <strong>{failure.name}</strong></> : null}{failure.message ? <>: <span className="mono">{failure.message}</span></> : null}</span>
            </p>
          )}
          {s.runs.length > 0 && (
            <Disclosure label={`Every run, in order (${s.runs.length})`} className="runs">
              <ol>
                {s.runs.map((r, i) => {
                  const f = r.passed ? null : firstFailure(r.output);
                  return (
                    <li key={i} className={r.passed ? 'pass' : 'fail'}>
                      <span className={`run-state tone-${r.passed ? 'pass' : 'fail'}`}><Icon m={r.passed ? 'passed' : 'failed'} />{r.passed ? 'Pass' : 'Fail'}</span>
                      <span className="run-what">{runLabel(r)} <span className="sha">{short(r.sha)}</span>{r.isolation === 'env' ? <span className="faint"> · no sandbox</span> : null}
                        {f && <span className="run-why">{f.name ? `${f.name}: ` : ''}{f.message ?? f.test}</span>}
                      </span>
                      <span className="mono faint">{r.durationMs} ms</span>
                    </li>
                  );
                })}
              </ol>
            </Disclosure>
          )}
        </>
      )}
    </section>
  );
}

function Fix({ s }: { s: BoardState }) {
  const o = s.report?.outcome;
  const verified = o?.fixReadiness === 'verified';
  const suite = s.runs.filter((r) => r.role === 'clean_suite').at(-1);
  const tests = suite ? (suite.output.match(/^# (?:tests|pass) (\d+)/m)?.[1]) : undefined;
  if (s.report && !o?.confirmedSha) return null; // nothing to fix in the code; the verdict says why
  return (
    <section className="block o-fix" aria-labelledby="fix-h">
      <div className="block-head">
        <h2 id="fix-h"><Icon m="fix" size="m" /> {verified ? 'Verified fix' : 'Fix'}</h2>
        {verified && <span className="count tone-pass"><Icon m="passed" /> Passes the repro test and the full suite{tests ? ` (${tests} tests)` : ''} on a clean checkout</span>}
      </div>
      {s.diff && verified ? <DiffBlock diff={s.diff} /> : (
        <p className="placeholder">{
          s.steps.fix?.status === 'running' ? 'Writing a fix, then re-running it on a clean checkout against the repro test and the full suite.'
            : s.ended && !s.report ? 'Not reached before the investigation stopped.'
            : o?.status === 'cause_confirmed' ? `No fix passed verification. ${o.reasons.at(-1) ?? ''} Roll back the deploy, or fix it by hand: the repro test below shows when it is fixed.`
              : 'Appears once the cause is proven.'}</p>
      )}
    </section>
  );
}

function CiGap({ s }: { s: BoardState }) {
  const g = s.report?.ciGap;
  if (!g) return null;
  return (
    <section className="block o-ci" aria-labelledby="ci-h">
      <div className="block-head"><h2 id="ci-h"><Icon m="ciMissed" size="m" /> Why CI missed it</h2></div>
      <p className="prose">
        {g.suite ? `The existing suite ${g.suite.passed ? 'passed' : 'failed'} on the failing deploy${g.suite.tests != null ? ` (${g.suite.tests} tests)` : ''}. ` : ''}
        {g.closest ? <>The closest test is <span className="mono">{g.closest.path}</span>, which imports {g.closest.imports.map((p, i) => <span key={p}>{i ? ', ' : ''}<span className="mono">{p}</span></span>)}.</> : 'No existing test imports the changed files or the failing stack.'}
      </p>
      {g.allowances.map((a, i) => (
        <div className="allowance" key={i}>
          <p><span className="mono">{a.file}:{a.line}</span> {a.note}</p>
          <pre className="code one" tabIndex={0}><span>{a.code}</span></pre>
        </div>
      ))}
    </section>
  );
}

function Repro({ s }: { s: BoardState }) {
  const reproStep = s.steps.reproduce?.status;
  if (s.report && !s.repro && !s.report.outcome.confirmedSha && s.runs.length === 0) return null;
  return (
    <section className="block o-repro" aria-labelledby="repro-h">
      <div className="block-head"><h2 id="repro-h"><Icon m="reproTest" size="m" /> Reproducing test</h2>{s.report?.reproTest && <span className="count mono">{s.report.reproTest.path}</span>}</div>
      {s.repro ? <CodeBlock code={s.repro} label="Reproducing test" /> : (
        <p className="placeholder">{reproStep === 'running' ? 'Writing a test that must fail on the suspect and pass on its parent.'
          : s.ended && !s.report ? 'No test was written before the investigation stopped.'
          : s.report ? 'Not reproduced: no candidate test failed on the suspect and passed on its parent. Culprit reports what the evidence supports.'
            : s.runs.some((r) => !r.passed) ? 'Failure reproduced. Narrowing it down to one commit before showing the test.'
              : 'Waiting for a suspect commit.'}</p>
      )}
    </section>
  );
}

// ── reasoning: possible causes, then the timeline ──────────────────────────
const KIND_LABEL: Record<Hypothesis['kind'], string> = {
  code_change: 'Code change', config_change: 'Config change', dependency_change: 'Dependency change', traffic_or_data: 'Traffic volume', input_data: 'Input data · contributing condition', infrastructure: 'Infrastructure',
};
const STATUS: Record<Hypothesis['status'], { word: string; icon: Meaning; tone: Tone }> = {
  confirmed: { word: 'Proven', icon: 'guilty', tone: 'fail' },
  supported: { word: 'Supported', icon: 'supported', tone: 'neutral' },
  open: { word: 'Checking', icon: 'running', tone: 'run' },
  unknown: { word: 'Unknown', icon: 'unknown', tone: 'neutral' },
  eliminated: { word: 'Ruled out', icon: 'ruledOut', tone: 'neutral' },
};

function Cause({ h }: { h: Hypothesis }) {
  const st = STATUS[h.status];
  return (
    <li className={`hyp ${h.status}`} key={`${h.id}-${h.status}`}>
      <span className={`hyp-mark tone-${st.tone}`} key={h.status}><Icon m={st.icon} size="m" /></span>
      <div className="hyp-body">
        <div className="hyp-meta"><span className="hyp-kind"><Icon m={KIND_ICON[h.kind]} />{KIND_LABEL[h.kind]}{h.suspectSha ? <span className="mono"> · {short(h.suspectSha)}</span> : null}</span><span className={`hyp-status tone-${st.tone}`}>{st.word}</span></div>
        <p className="hyp-title">{h.title}</p>
        {h.proposals?.length ? <p className="hyp-proposals" title="The model's wording for ideas filed under this check. The status applies to the claim above, not to these.">Proposed as {h.proposals.map((p) => `“${p}”`).join(', ')} · not judged</p> : null}
        {h.evidence.length > 0 && (
          <ul className="hyp-ev">
            {h.evidence.map((e, i) => {
              const m: Meaning = e.unknown ? 'unknown' : e.supports ? 'evidenceFor' : 'evidenceAgainst';
              return <li key={i}><Icon m={m} label={e.unknown ? 'Unknown' : e.supports ? 'Supports' : 'Against'} /><span>{e.summary}</span></li>;
            })}
          </ul>
        )}
      </div>
    </li>
  );
}

function Causes({ s }: { s: BoardState }) {
  const order = { confirmed: 0, supported: 1, open: 2, unknown: 3, eliminated: 4 } as const;
  const standing = s.hypotheses.filter((h) => h.status !== 'eliminated').sort((a, b) => order[a.status] - order[b.status]);
  const out = s.hypotheses.filter((h) => h.status === 'eliminated');
  return (
    <section className="block o-causes" aria-labelledby="causes-h">
      <div className="block-head"><h2 id="causes-h">Possible causes</h2>{s.hypotheses.length > 0 && <span className="count">{out.length} of {s.hypotheses.length} ruled out by evidence</span>}</div>
      {s.hypotheses.length === 0 ? <Skeleton rows={4} /> : (
        <>
          {standing.length > 0 && <ul className="hyps">{standing.map((h) => <Cause key={`${h.id}-${h.status}`} h={h} />)}</ul>}
          {out.length > 0 && (
            <>
              <h3 className="group-h">Ruled out by evidence</h3>
              <ul className="hyps">{out.map((h) => <Cause key={`${h.id}-${h.status}`} h={h} />)}</ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

const TL_ICON: Record<TimelineItem['kind'], Meaning> = { commit: 'commit', deploy: 'deploy', first_error: 'firstError', error_spike: 'errorSpike', alert: 'alert' };

function Timeline({ s }: { s: BoardState }) {
  const guilty = s.report?.outcome.confirmedSha;
  return (
    <section className="block o-timeline" aria-labelledby="tl-h">
      <div className="block-head"><h2 id="tl-h">Timeline</h2><span className="count">{s.timeline.length ? `${s.timeline.length} events` : ''}</span></div>
      {s.timeline.length === 0 ? <Skeleton rows={5} /> : (
        <ol className="tl">
          {s.timeline.map((t, i) => {
            const isGuilty = t.kind === 'commit' && t.ref === guilty;
            return (
              <li key={i} className={`tl-item ${t.kind} ${isGuilty ? 'guilty' : ''}`}>
                <div className="tl-node">{t.kind === 'commit' && t.author ? <Face name={t.author} size={24} /> : <Icon m={TL_ICON[t.kind]} />}</div>
                <div>
                  <div className="tl-time mono">{clock(t.ts)}</div>
                  <div className="tl-title">
                    {t.kind === 'commit' && <span className="sha">{t.title.split(' ')[0]}</span>}
                    {t.kind === 'commit' ? t.title.split(' ').slice(1).join(' ') : t.title}
                  </div>
                  {t.author && <div className="tl-sub">{t.author}{isGuilty ? <span className="tone-fail"> · <Icon m="guilty" /> guilty commit</span> : ''}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

// ── model routing ──────────────────────────────────────────────────────────
const STEP_NAME: Record<string, string> = { hypotheses: 'Explanations', reproduce: 'Repro test', bisect: 'Bisect', fix: 'Fix', report: 'Summary' };

function ActivityPanel({ s, onClose }: { s: BoardState; onClose: () => void }) {
  const rows = activityByStep(s.calls, s.runs, s.stepTimes);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <section className="activity" aria-label="Model activity per step" id="activity">
      <div className="activity-head">
        <h3>Model activity per step</h3>
        <button className="btn icon" onClick={onClose} aria-label="Close model activity" title="Close (Esc)"><Icon m="close" /></button>
      </div>
      <div className="table-scroll" tabIndex={0}>
        <table>
          <thead><tr><th>Step</th><th>Served model</th><th>Calls</th><th>Retries</th><th>Hedges</th><th>Model time</th><th>Tokens in / out</th><th>Test runs</th><th>Test time</th><th>Step wall time</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.step} className={r.step === 'total' ? 'total' : undefined}>
                <td>{r.step === 'total' ? 'Total' : STEP_NAME[r.step] ?? r.step}</td><td className="mono">{r.models.join(', ') || '–'}</td><td>{r.calls}</td><td>{r.retries}</td><td>{r.hedges}</td>
                <td className="mono">{secs(r.modelMs)}</td><td className="mono">{r.tokensIn.toLocaleString()} / {r.tokensOut.toLocaleString()}</td>
                <td>{r.testRuns}</td><td className="mono">{secs(r.testMs)}</td><td className="mono">{r.step === 'total' ? secs(s.report?.durationMs) : secs(r.wallMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="activity-note">Model and test time are sums of individual calls and runs. Hedged lanes and parallel test runs overlap, so they can exceed a step's wall time. Retries are re-asks after a cut-off reply; hedges are second lanes started when the first was slow.</p>
    </section>
  );
}

function Strip({ s }: { s: BoardState }) {
  const [open, setOpen] = useState(false);
  const steps = activityByStep(s.calls, [], {}).filter((r) => r.step !== 'total' && r.calls > 0);
  const tokens = s.calls.reduce((n, c) => n + (c.completionTokens ?? 0), 0);
  return (
    <footer className="strip" aria-label="Model routing">
      {open && <ActivityPanel s={s} onClose={() => setOpen(false)} />}
      <div className="strip-title"><Icon m="routing" /> Nexus Auto routing</div>
      <ul className="calls">
        {steps.length === 0 && <li className="faint">Each step is routed to a model by Nexus Auto. Served models appear here as they answer.</li>}
        {steps.map((r) => (
          <li className="call" key={r.step}>
            <span className="call-step">{STEP_NAME[r.step] ?? r.step}</span>
            <Icon m="modelCall" />
            <b className="mono">{r.models.join(', ')}</b>
            <span className="mono faint">{secs(r.modelMs)}</span>
          </li>
        ))}
      </ul>
      {s.calls.length > 0 && <span className="totals"><span className="mono">{s.calls.length}</span> {s.calls.length === 1 ? 'call' : 'calls'} · <span className="mono">{tokens.toLocaleString()}</span> tokens out</span>}
      <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="activity" disabled={s.calls.length === 0}>Details</button>
    </footer>
  );
}

function Skeleton({ rows }: { rows: number }) {
  return <div aria-hidden>{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - ((i * 17) % 40)}%` }} />)}</div>;
}

export function Board({ s, summary, onBack }: { s: BoardState; summary?: Summary; onBack: () => void }) {
  return (
    <div className={`app ${s.live ? 'is-live' : ''}`}>
      <Topbar s={s} onBack={onBack} />
      <div role="status">{s.disconnected && !s.report && (
        <div className="conn tone-human"><Icon m="offline" /> Lost connection to the Culprit server. Retrying; the investigation keeps running on the server.</div>
      )}</div>
      <main className="main">
        <div className="case-col">
          {s.report ? <Verdict s={s} summary={summary} /> : s.ended ? <Stopped s={s} /> : <Progress s={s} />}
          <Proof s={s} />
          <Fix s={s} />
          <CiGap s={s} />
          <Repro s={s} />
        </div>
        <aside className="reason-col" aria-label="Reasoning">
          <Causes s={s} />
          <Timeline s={s} />
        </aside>
      </main>
      <Strip s={s} />
    </div>
  );
}
