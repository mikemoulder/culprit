# Culprit: the incident detective

> _Working name. Rename any time; it costs nothing later._
> Fireworks Ultra-fast Buildathon: **Indie track**, **Open + closed** model option.
> Hard deadline: **Sun Dec 20, 8:59 PM PST = Mon Dec 21, 04:59 UTC** (the earlier of the two published times). Our own target: **submitted by Mon Dec 21, 02:00 UTC**.

---

## 1. One sentence

**When production breaks, Culprit finds the guilty commit, proves it with a failing test, and hands you a tested fix, all within minutes of the alert.**

The 180-character submission description:
> Culprit investigates production incidents for you: it finds the guilty commit, proves it with a reproducing test, and opens a verified fix PR minutes after the alert.

---

## 2. The problem

- An alert fires, often at night. An engineer wakes up and has to piece together *what changed* from logs, error traces, recent commits, deploys and config, under pressure.
- Most of that time goes to **searching and correlating**, not fixing. The fix is often a few lines once the cause is known.
- Small teams (startups, indie developers, open-source maintainers) have no dedicated reliability engineers and no expensive observability suites. The person who gets paged is also the person shipping features.
- Existing "AI debugging" tools usually **guess**: they read a stack trace and suggest something plausible. An engineer can't trust an unproven guess at 3am.

## 3. Who it's for

**Primary user:** an on-call engineer on a small team (1–20 engineers) who runs a web app from a GitHub repo and gets alerts from their app or error tracker.

**What they get:** less time from "alert fired" to "I know the cause and have a safe fix", with evidence they can check in seconds.

---

## 4. The solution

Culprit is triggered by an alert. It then works through an **investigation**, with every step shown live:

1. **Gather:** pull the error events and logs around the alert, the recent commits and deploys from GitHub, and any config or dependency changes.
2. **Timeline:** build one ordered timeline: deploy → first error → error spike → alert.
3. **Hypotheses:** list 3–5 competing explanations (bad commit, config change, dependency bump, traffic or data edge case), each with the evidence for and against it.
4. **Test them in parallel:** for each hypothesis, run a concrete check (e.g., "does the error first appear after deploy X?", "does the stack trace touch files changed in commit Y?"). Eliminate hypotheses on screen.
5. **Reproduce:** write a **test that reproduces the failure**, and run it in a sandbox on the suspect commit. It must **fail**.
6. **Bisect (when unsure):** run `git bisect` automatically, using the repro test, to pin down the exact commit.
7. **Fix:** generate a fix and run the repro test plus the existing test suite. Both must **pass**.
8. **Report:** post to Slack/Discord with the root cause, evidence links, confidence, and buttons: **Open fix PR** / **Roll back** / **Dismiss**.
9. **Postmortem:** draft a postmortem (timeline, cause, impact, fix, prevention) and save the incident for future reference.

### Principles that make it trustworthy
- **Proof over guessing:** the fail→pass repro test is the headline. If we can't reproduce the bug, we say so.
- **Evidence for every claim:** each statement links to a log line, a diff hunk, a deploy record or a test result.
- **A human decides:** Culprit never merges or rolls back on its own.
- **Honest confidence:** a confidence level, with the reason ("reproduced + bisected" vs "correlated only").

---

## 5. Features, prioritized

### MUST (the demo depends on these)
- [ ] Demo app ("the shop"): small web store with a real test suite, structured logs and error capture
- [ ] 2–3 pre-built "incident scenarios": realistic bad commits we can push live (see §7)
- [ ] Alert intake: webhook endpoint that starts an investigation
- [ ] Context gathering: logs/errors in a time window, plus git history (commits, diffs, timestamps)
- [ ] Timeline builder
- [ ] Hypothesis generation + parallel checks + elimination
- [ ] Sandbox runner: check out a commit, run a test, with timeouts and isolation
- [ ] Repro test generation (must fail on the bad commit, must pass before it)
- [ ] Fix generation, verified by the repro test + full suite
- [ ] Live investigation board UI (timeline, hypotheses being crossed off, evidence, red→green test)
- [ ] Final report with root cause, evidence, confidence

### SHOULD (strong additions, built after MUST works end to end)
- [ ] Automated `git bisect` with the repro test
- [ ] Opens a real GitHub pull request with the fix and the new test
- [ ] Slack or Discord message with action buttons
- [ ] Rollback suggestion (revert PR) as the "safe option"
- [ ] Postmortem generation (markdown)
- [ ] "Time to root cause" timer shown on screen

### COULD (only if ahead of schedule)
- [ ] Incident memory: "this looks like the incident on Dec 3, same module"
- [ ] Real error-tracker intake (e.g., Sentry-style webhook format)
- [ ] Point it at any public GitHub repo with a test suite

### WON'T (explicitly out of scope)
- Auto-merging or auto-deploying fixes
- Supporting every language. **One stack, done well** (see §8)
- A full observability platform, dashboards or metrics storage

---

## 6. How it handles failure (the "technical execution" story)

| Situation | What Culprit does |
|---|---|
| Can't reproduce the bug | Says "not reproduced", lowers confidence, still reports the best-supported hypothesis + evidence |
| Repro test passes on the bad commit (bad test) | Discards the test, retries with feedback (max N attempts), then reports honestly |
| Fix breaks other tests | Rejects the fix, retries with the failing-test output, then falls back to the "Roll back" suggestion |
| Several commits look guilty | Runs bisect with the repro test |
| Model call fails or times out | Retries with backoff, then falls back to another model, and logs it on the board |
| Sandbox hangs | Hard timeout + kill, and marks that step "inconclusive" |
| Not enough evidence | Says so. Never invents a cause |

---

## 7. The demo (recorded, human narration, about 3 minutes)

**Structure required by the organizers:** problem → walkthrough → working demo with real input → "My favorite feature about Fireworks Nexus is…"

| Time | On screen | Narration (you, in your own voice) |
|---|---|---|
| 0:00–0:20 | Phone buzzing with an alert at 3am, then a messy terminal | The problem: you get paged, and you spend an hour digging through logs and commits |
| 0:20–0:35 | The shop running normally | "This is a real app with real tests. Watch what happens when a teammate pushes a small change." |
| 0:35–0:50 | A commit is pushed and deployed, checkouts start failing, the alert fires in Slack | "Checkout is broken. Culprit has already started." |
| 0:50–1:50 | **Investigation board:** timeline builds, hypotheses crossed off, commit highlighted, repro test turns **red**, fix applied, test turns **green** | Explain each step briefly. **This is the aha moment** |
| 1:50–2:15 | Slack message: root cause, confidence, "Open fix PR". Click it to show the PR with test + fix | "Root cause, proof and a fix, about 90 seconds after the alert." |
| 2:15–2:40 | Quick look at the architecture + failure handling (a scenario it *can't* reproduce, shown honestly) | Engineering choices, failure handling |
| 2:40–3:00 | Nexus dashboard: models used, savings | "My favorite feature about Fireworks Nexus is…" + a real example from the build |

### Incident scenarios (pick 2–3; all must be realistic and reproducible)
1. **Rounding bug:** a "refactor" switches price math to floats, and the checkout total is off by a cent, so payment validation rejects it.
2. **Missing null check:** a new "discount code" feature crashes when no code is given.
3. **Config/dependency change:** a renamed environment variable or a changed default breaks one route. This tests a non-commit hypothesis.
4. **Red herring:** two commits land together and only one is guilty. This shows bisect.

---

## 8. Architecture (first proposal; finalized in the architecture step)

```
            ┌─────────────────────┐
 alert ───▶ │  Intake (webhook)   │
            └─────────┬───────────┘
                      ▼
            ┌─────────────────────┐   events (SSE/WebSocket)   ┌──────────────────────┐
            │  Investigator       │ ─────────────────────────▶ │  Investigation board │
            │  (orchestrator)     │                            │  (web UI)            │
            └──┬──────┬──────┬────┘                            └──────────────────────┘
               │      │      │
     ┌─────────┘      │      └──────────┐
     ▼                ▼                 ▼
┌──────────┐   ┌─────────────┐   ┌──────────────┐
│ Sources  │   │ LLM layer   │   │ Sandbox      │
│ logs,    │   │ Fireworks   │   │ git worktree │
│ errors,  │   │ (auto) +    │   │ + test run,  │
│ git/GH   │   │ Claude      │   │ timeouts     │
└──────────┘   └─────────────┘   └──────────────┘
                      │
                      ▼
            ┌─────────────────────┐
            │ Outputs: Slack msg, │
            │ GitHub PR, postmortem│
            │ incident store (SQLite)│
            └─────────────────────┘
```

**Proposed stack (to confirm):**
- **TypeScript end to end:** Next.js for the board UI + a Node investigator service. One language, one repo.
- **Demo shop:** a small Node/TypeScript app with a real test suite (Vitest), structured JSON logs.
- **Sandbox:** `git worktree` per commit + child process with hard timeouts. Docker isn't installed on this machine; add it only if needed.
- **LLM:** OpenAI-compatible client against Fireworks (`model: "auto"`, about 1,500 tok/s measured) for the high-volume steps (hypotheses, checks, log summarizing). Claude for the hardest steps (fix generation), since we're Open + closed.
- **Storage:** SQLite for incidents.
- **Integrations:** GitHub (Octokit) for PRs. A Slack incoming webhook or a Discord webhook for messages.

---

## 9. How we use Nexus (required: pass/fail)

- **Building:** the whole project is built with Claude Code connected via `nexus claude`, using Nexus Auto (open + closed). This is the requirement.
- **Proof:** each builder sends an Analytics → Usage screenshot and a Savings screenshot, redacted, plus a short note on how the Nexus work contributed.
- **Bonus (not required):** at runtime, Culprit's high-volume reasoning runs on Fireworks' ultra-fast models (measured: `deepseek-v4p1-flash-1214-ultrafast`, about 900–1,550 tok/s, about 0.8 s to first token). That's what makes testing 5 hypotheses in parallel feel instant. Great material for "My favorite feature about Fireworks Nexus is…".
- Keep notes **during the build** of concrete Nexus moments (e.g., a hard bug Auto routed to a stronger model, speed wins) for the video and the write-up.

---

## 10. Mapping to the judging criteria (Indie)

| Criterion | Weight | How Culprit scores |
|---|---|---|
| User value | 40% | Hours of on-call debugging become minutes; evidence and proof make it trustworthy; built for teams without reliability engineers |
| Technical execution | 30% | Multi-source correlation, parallel hypothesis testing, sandboxed reproduction, automated bisect, verified fixes, explicit failure handling (§6) |
| Presentation & demo | 25% | A live break-and-fix story on one screen; red→green proof is the aha |
| Documentation | 5% | One-command setup; demo shop + scenarios included; model settings documented |

---

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Repro-test generation is unreliable | Constrain it: give the model the stack trace, the diff and the existing test style; validate with fail-on-bad/pass-on-good; retry with feedback |
| Scope creep | MUST list first, end to end, by end of Dec 19. Nothing from SHOULD until MUST works |
| Demo flakiness | Scenarios are scripted and tested repeatedly; record the demo, with a backup recording of a successful run |
| Too narrow ("only works on your demo app") | Show it on a second scenario it hasn't seen; COULD: point it at a public repo |
| Usage limits on Nexus Pro pause our build | Watch the dashboard; keep closed-model use for hard steps |
| Deadline confusion | Treat 04:59 UTC Mon as final; aim for 02:00 UTC |

---

## 12. Questions judges will ask (with answers)

- **"How is this different from asking ChatGPT about my stack trace?"** It doesn't guess. It reproduces the failure with a test, shows the test failing on the bad commit and passing with the fix, and links every claim to evidence.
- **"What if it's wrong?"** It reports confidence and why, never acts on its own, and says "not reproduced" when it can't prove the cause. We show such a case in the demo.
- **"Does it only work on your demo app?"** The investigator only needs a git repo, a test command and logs/errors. We show a second scenario [and a public repo, if built].
- **"Why not just roll back?"** Rollback is offered as the safe option. Culprit also tells you *why*, so the fix doesn't come back next week.
- **"How did you use Nexus?"** Built entirely through Nexus Auto with Claude Code; runtime reasoning also on Fireworks ultra-fast models. Show the dashboard.

---

## 13. Timeline (UTC)

| When | Goal |
|---|---|
| **Dec 18 (tonight)** | Connect this session to Nexus. Architecture locked. Repo set up. Demo shop + test suite + first incident scenario. Investigator runs one scenario end to end in the terminal (ugly is fine) |
| **Dec 19** | Hypotheses + parallel checks, sandbox repro, fix + verify, bisect. Investigation board UI live. **All MUST items done by end of day** |
| **Dec 20 (day)** | SHOULD items: GitHub PR, Slack/Discord, rollback, postmortem. Second and third scenarios. Failure-handling polish. README + architecture diagram |
| **Dec 20 (evening)** | Rehearse the demo, **you record the narrated video**, take dashboard screenshots, write the overview |
| **by Dec 21 02:00** | **Submitted** on HackerSquad. Buffer until 04:59 |

---

## 14. Submission checklist

- [ ] Public GitHub repo (README: setup, dependencies, model settings, architecture, how to run the scenarios)
- [ ] Description of 180 characters or fewer
- [ ] Project overview: user, problem, approach
- [ ] Demo video, **your own voice** (no AI voiceover), real input, shows how Nexus was used, ends with "My favorite feature about Fireworks Nexus is…"
- [ ] Builder info: track (Indie), coding agent (Claude Code), model option (Open + closed)
- [ ] Private: redacted Analytics → Usage + Savings screenshots + a short note on how Nexus contributed
- [ ] Keep a timestamped copy of the submission; keep links live through judging

---

## 15. Open decisions

- Final name (Culprit is a placeholder)
- Slack or Discord for the alert channel (whichever you use; Discord may suit the Fireworks crowd)
- Whether to also host it online for judges, or local + video only
