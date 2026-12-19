import { useState } from 'react';
import { portrait } from '../people';
import { OUTCOME_LABEL, type Summary } from '../types';
import { Icon, KIND_ICON, stateLook } from './icons';

// Demo incidents. Four are a realistic bad commit that passes the shop's CI and breaks production; in the
// fifth no commit is guilty, and the right answer is to say so. `kind` is the type of the change that
// breaks things, with the same icon the board uses for that cause type.
const SCENARIOS = [
  { id: 'rounding', kind: 'code_change', title: 'Rounding refactor', note: 'Prices move to float dollars. The payment gateway rejects every checkout.' },
  { id: 'currency', kind: 'config_change', title: 'Config change', note: 'A currency override ships with a lowercase default.' },
  { id: 'discount-null', kind: 'code_change', title: 'Null discount code', note: 'A null discount code from mobile crashes one checkout in seven.' },
  { id: 'red-herring', kind: 'code_change', title: 'Two commits, one culprit', note: 'A catalog rename ships beside the real bug.' },
  { id: 'payment-outage', kind: 'infrastructure', title: 'Payment provider outage', note: 'The provider fails as a harmless deploy ships. No commit is guilty.' },
] as const;

const secs = (ms?: number) => (ms ? `${(ms / 1000).toFixed(1)} s` : '');
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** The latest verified case, shown as its own evidence: who, what, and the recorded runs that prove it. */
function LatestCase({ c, onOpen }: { c: Summary; onOpen: () => void }) {
  const face = portrait(c.suspectAuthor);
  return (
    <article className="case">
      <p className="case-alert">{c.alert.title}</p>
      <div className="case-who">
        {face ? <img src={face} alt="" /> : <span className="case-noface"><Icon m="commit" size="m" /></span>}
        <div>
          <h2><span className="sha">{c.outcome?.confirmed}</span>{c.suspectSubject}</h2>
          <p>{c.suspectAuthor ? `${c.suspectAuthor}'s commit. ` : ''}Found and fixed in {secs(c.durationMs)}, cause confidence {c.outcome?.causeConfidence}.</p>
        </div>
      </div>
      <ol className="case-proof" aria-label="Recorded test runs">
        {(c.proof ?? []).map((p, i) => (
          <li key={i} className={p.passed ? 'pass' : 'fail'}><Icon m={p.passed ? 'passed' : 'failed'} /><span>{p.label}: <b>{p.passed ? 'passes' : 'fails'}</b></span><span className="mono">{p.sha}</span></li>
        ))}
      </ol>
      <div className="case-actions">
        <button className="btn" onClick={onOpen}>Open the case</button>
        {c.pr && <a className="btn" href={c.pr.url} target="_blank" rel="noreferrer"><Icon m="pr" /> Fix PR #{c.pr.number}</a>}
      </div>
    </article>
  );
}

export function Lobby({ list, error, onOpen }: { list: Summary[]; error: string | null; onOpen: (id: string, replay?: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [scenario, setScenario] = useState<string>(SCENARIOS[0].id);
  const [msg, setMsg] = useState<string | null>(null);
  const simulate = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch('/api/demo/incident', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario }) });
      if (!r.ok) throw new Error((await r.json()).error ?? `Server replied ${r.status}`);
      setMsg('Deploying a bad commit to the Ember Goods shop. The case opens when the alert fires.');
    } catch (e) {
      setMsg((e as Error).message);
      setBusy(false);
    }
  };
  const running = list.find((i) => i.status === 'running');
  const solved = list.filter((i) => i.status === 'done' && i.outcome?.status === 'verified_fix');
  const latest = solved.find((i) => i.pr) ?? solved[0];
  const earlier = list.filter((i) => i !== latest).slice(0, 6);

  return (
    <div className="lobby">
      <header className="topbar">
        <div className="wordmark"><Icon m="brand" size="m" /> Culprit</div>
        <div className="crumbs"><span>/</span><b>ember-goods</b><span>/</span><b>production</b></div>
        <div className="spacer" />
        {error ? <span className="banner tone-human" role="status"><Icon m="offline" /> {error}</span> : <span className="live"><span className="dot" /> Watching for alerts</span>}
      </header>
      <div className="lobby-body">
        <section className="lobby-act" aria-labelledby="lobby-title">
          <h1 id="lobby-title">Find the commit that broke production. Prove it. Fix it.</h1>
          <p className="lede">When an alert fires, Culprit reads the logs, deploys and git history, and writes a test that fails on the guilty commit and passes on its parent. Then it checks a fix against that test and your whole suite, and opens a pull request when you choose to.</p>

          <fieldset className="scenarios" disabled={busy}>
            <legend>Choose an incident for the demo shop</legend>
            {SCENARIOS.map((sc) => (
              <label key={sc.id} className={`scenario ${scenario === sc.id ? 'on' : ''} ${sc.kind === 'infrastructure' ? 'wide' : ''}`}>
                <input type="radio" name="scenario" value={sc.id} checked={scenario === sc.id} onChange={() => setScenario(sc.id)} />
                <span className="scenario-title"><Icon m={KIND_ICON[sc.kind]} />{sc.title}</span>
                <span className="scenario-note">{sc.note}</span>
              </label>
            ))}
          </fieldset>
          <div className="lobby-go">
            <button className="btn lg primary" onClick={simulate} disabled={busy}>
              {busy ? <><Icon m="running" /> Waiting for the alert</> : <><Icon m="start" /> Break production</>}
            </button>
            <span className="lobby-hint">Deploys a bad commit to a real local shop and sends it traffic.</span>
          </div>
          {msg && <p className="lobby-msg" role="status">{msg}</p>}
        </section>

        <section className="lobby-cases" aria-label="Cases">
          {running && (
            <a className="case-running" href={`#/i/${running.id}`} onClick={(e) => { e.preventDefault(); onOpen(running.id); }}>
              <Icon m="running" className="tone-run" /> <span><b>Investigating now</b> {running.alert.title}</span>
            </a>
          )}
          {latest ? <LatestCase c={latest} onOpen={() => onOpen(latest.id)} /> : (
            <div className="empty">No cases yet. Break production to watch the first investigation.</div>
          )}
          {earlier.length > 0 && (
            <div className="earlier">
              <h3>Earlier cases</h3>
              <ul>
                {earlier.map((i) => {
                  const st = i.status === 'running' ? 'running' : i.status === 'failed' || !i.outcome ? 'stopped' : i.outcome.status;
                  const look = stateLook(st);
                  const label = st === 'running' ? 'Investigating' : st === 'stopped' ? 'Stopped' : OUTCOME_LABEL[i.outcome!.status];
                  const sha = i.outcome?.confirmed ?? i.outcome?.suspected;
                  return (
                    <li key={i.id}>
                      <a href={`#/i/${i.id}`} onClick={(e) => { e.preventDefault(); onOpen(i.id); }}>
                        <span className={`row-state tone-${look.tone}`}><Icon m={look.icon} />{label}</span>
                        <span className="row-what">
                          {sha ? <><span className="sha">{sha}</span>{i.suspectSubject}</> : i.outcome?.leading ? <>Leading explanation, not proven: {i.outcome.leading.title.charAt(0).toLowerCase() + i.outcome.leading.title.slice(1)}</> : i.alert.title}
                        </span>
                        <span className="row-when mono">{when(i.startedAt)}{i.durationMs ? ` · ${secs(i.durationMs)}` : ''}</span>
                        <span className="row-alert">{i.alert.title}</span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
