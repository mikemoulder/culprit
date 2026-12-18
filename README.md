# Culprit

**When production breaks, Culprit finds the commit that did it, proves it with a test that fails on that commit and passes on its parent, and opens a pull request with a fix that already passes your suite.**

[Real fix PR it opened](https://github.com/mikemoulder/ember-goods/pull/1) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Reliability](#reliability)

![Culprit investigating a checkout outage: timeline, hypotheses ruled out, a failing repro test on the guilty commit, a passing one on its parent, and a verified fix](docs/media/investigation.gif)

Built for the Fireworks Ultra-fast Buildathon (Indie track). Every model call goes through **Fireworks Nexus Auto** (`model: "auto"`), and the project itself was written with Claude Code connected through Nexus.

---

## The problem

It is 3am and checkout is failing. The on-call engineer has an alert, a wall of logs, and a deploy that shipped six commits by four people. CI was green. The next hour goes to reading diffs and guessing, and the guess that ends the incident is often "roll everything back", which also throws away the five good commits.

The hard part is not finding a suspicious diff. Any model can point at one. The hard part is **knowing**: being sure enough of the cause to act on it, and sure enough of the fix to ship it at 3am.

## What Culprit does

Culprit treats the incident like a case, and it does not report a cause it cannot prove.

1. **Reads the evidence.** Error logs, the deploy history, the alert, and the git history between the last healthy release and the failing one. Errors are grouped by signature and laid out on one timeline.
2. **Proposes competing explanations.** A code change, a config change, a dependency change, a shift in traffic. The model proposes; it does not decide.
3. **Eliminates them with evidence.** Deterministic checks, not model opinion: did errors start exactly at a deploy, did the commit touch a file in the failing stack trace, did any config or lockfile change, did request volume move.
4. **Reproduces the failure.** The model writes a test. Culprit runs it in throwaway git worktrees. It only counts as proof if it **fails on the suspect commit and passes on its parent**.
5. **Bisects** when more than one commit survives, using that test.
6. **Writes a fix and verifies it.** The fix only counts if the repro test passes **and the full existing suite still passes**.
7. **Opens a pull request** with the fix, the repro test, and the whole case in the description. It never merges.

![The verdict: guilty commit and author, high confidence, a proof rail showing parent pass, guilty fail, with-fix pass, and the verified diff](docs/media/verdict.png)

The confidence label means something specific. **High** means reproduced and verified: the test fails on the guilty commit, passes on its parent, and passes with the fix alongside the full suite. Anything short of that is reported as lower confidence, with the reason.

### The pull request

Culprit branches from the failing deploy, applies the verified fix, adds the repro test so the regression stays caught, and opens a PR whose description is the case file: root cause, a proof table, every hypothesis it ruled out and why, and the timeline.

![Pull request #1 on GitHub, opened by Culprit: root cause, proof table and eliminated hypotheses](docs/media/github-pr.png)

[PR #1 is live](https://github.com/mikemoulder/ember-goods/pull/1). We cloned its branch fresh from GitHub and ran the tests: **17 of 17 pass** (the original 16 plus Culprit's), and Culprit's test **fails on `main`**, which is the broken deploy.

## Four incidents to break on purpose

The demo ships a small store, **Ember Goods** (`demo/shop`, no dependencies, 16 tests), and four ways to break it. In each one, CI passes on the bad code, because the tests are loose in a realistic way, and production fails.

![Scenario picker: rounding refactor, config change, partial outage, two commits one culprit](docs/media/scenarios.png)

| Scenario | What ships | Why it is hard |
|---|---|---|
| Rounding refactor | Pricing moves from integer cents to float dollars | The tests allow a one cent tolerance; the payment gateway does not |
| Config change | A currency default becomes lowercase `'usd'` | The guilty change is in config, so the config hypothesis must be confirmed, not eliminated |
| Partial outage | A null discount code from mobile crashes a refactored lookup | Only about one checkout in seven fails, so traffic looks almost normal |
| Two commits, one culprit | The null-discount bug ships beside an innocent catalog rename | Two plausible suspects; Culprit has to bisect and clear the innocent one with a test |

Scenario sources: `scripts/scenarios/*.mjs`. Each one is a real commit made to a real git repo, deployed, and hit with real traffic, which writes the real logs Culprit reads.

## How it works

```mermaid
flowchart TB
  shop["Ember Goods shop: git repo, deploys, logs<br/>demo/shop + scripts/demo.mjs"]
  server["HTTP API, alert webhook, SSE stream<br/>packages/server"]
  board["Live investigation board<br/>apps/board"]
  nexus["Fireworks Nexus Auto<br/>model: auto"]
  gh["GitHub pull request<br/>github.ts"]
  subgraph inv["packages/investigator"]
    direction TB
    g["1. Gather evidence, build timeline<br/>sources.ts"] --> h["2. Propose hypotheses<br/>model"]
    h --> c["3. Check evidence<br/>deterministic"]
    c --> r["4. Repro test on suspect and parent<br/>git worktrees, sandbox.ts"]
    r --> b["5. Bisect when several suspects survive"]
    b --> f["6. Fix, then repro test and full suite<br/>sandbox.ts"]
    f --> rep["7. Report: verdict, confidence, summary"]
  end
  shop -- "alert" --> server
  server --> g
  h & r & f & rep -. "model calls" .-> nexus
  rep -- "Open fix PR" --> gh
  server -- "events" --> board
```

| Part | What it does | Where |
|---|---|---|
| Investigator | The pipeline above. Emits typed events as it goes | `packages/investigator/src/investigate.ts` |
| Evidence sources | Logs, deploys, alerts, git history, error grouping | `packages/investigator/src/sources.ts` |
| Sandbox | One git worktree per commit under test; runs single test files or the whole suite with timeouts | `packages/investigator/src/sandbox.ts` |
| Model client | Fireworks client, served-model capture, truncation and invalid-JSON retries, hedged requests | `packages/investigator/src/llm.ts` |
| GitHub | Branch, commit, push and pull request with the case file as its description | `packages/investigator/src/github.ts` |
| Server | Alert webhook, investigation store, Server-Sent Events with replay, demo trigger, PR endpoint | `packages/server/src/index.ts` |
| Board | Live view: timeline, hypotheses being eliminated, the proof rail, the fix, and which model served each step | `apps/board/src/components/Board.tsx` |
| CLI | The same investigation in a terminal; writes a JSON report | `packages/investigator/src/cli.ts` |

## Fireworks Nexus

| How we use it | Where |
|---|---|
| Every model call uses `model: "auto"` against `https://api.fireworks.ai/inference/v1`, so Nexus Auto picks the model per request | `packages/investigator/src/llm.ts` |
| The model Nexus actually served is read from the `x-firerouter-served-model` response header and recorded per call, with tokens, latency and finish reason | `packages/investigator/src/llm.ts` |
| The board shows that routing live: each step, the model that served it, and how long it took | `apps/board/src/components/Board.tsx` (the strip at the bottom) |
| The project was built with Claude Code connected through Nexus (`nexus claude on`) | Usage proof is in the submission |

Culprit asks different kinds of questions in one investigation: propose hypotheses (open-ended reasoning), write a failing test (code against a specific bug), write a fix (code that must not break anything), summarize (short prose). Nexus Auto routes them independently, and the board shows where each one went. Across our testing the served models were `deepseek-v4p1-flash-1214`, its `-ultrafast` variant, and `glm-5p3`. On day one we measured the ultrafast variant at roughly 900 to 1,550 output tokens per second; which model you get depends on Nexus routing at the time, so we report the served model per call rather than assume one.

**Speed is what makes the proof affordable.** A proof needs several model calls and several sandboxed test runs. With fast inference, the model calls take seconds, and the whole investigation finishes in about the time it takes to open the logs by hand.

**Model settings**, for reproducing our results:

| Call | max_tokens | temperature | Hedge after |
|---|---|---|---|
| Propose hypotheses | 4,000 | 0.2 | 9 s |
| Write repro test | 8,000 | 0.2 (hedge lane 0.5) | 15 s |
| Write fix | 10,000 | 0.2 (hedge lane 0.5) | 15 s |
| Root cause summary | 2,000 | 0.2 | none |

A response cut off at `max_tokens` is retried once with double the budget. No `reasoning_effort` is set: in our tests its effect varied between requests, and Nexus uses it as a routing signal, so we leave routing to Nexus.

## Technical highlights

**Proof, not plausibility.** The model's job is to propose and to write code. Whether a hypothesis is supported is decided by deterministic checks over logs, deploys and diffs, and whether a commit is guilty is decided by running a test on two commits. A model that is confidently wrong cannot produce a high-confidence verdict, because the test it wrote has to fail and then pass.

**Real isolation.** Every test run happens in its own `git worktree` at the exact commit under test, so runs never touch the deployed tree or each other. That is also what makes bisect possible.

**Hedged model calls.** Routing means the occasional request lands on a slower path. If a step takes longer than usual (9 to 15 seconds depending on the step), Culprit starts a second attempt in parallel, in its own worktree, takes the first result that is actually usable, and cancels the other. The helper has its own unit tests (`packages/investigator/src/hedged.test.ts`). Effect below.

**Replayable investigations.** Every event is timestamped and persisted, so any investigation can be replayed on the board at its original pace (`#/i/<id>/replay`). The GIF above is a replay of the run that opened PR #1.

## Reliability

`scripts/reliability.sh N` resets the shop, breaks it, and runs a full investigation for every scenario, N times, then tabulates whether Culprit named the right commit.

| Run set | Runs | Right commit | High confidence | Fix verified | Median | Slowest |
|---|---|---|---|---|---|---|
| Before hedging | 20 (5 per scenario) | 20 | 20 | 20 | 16.3 s | 85.6 s |
| After hedging | 12 (3 per scenario) | 12 | 12 | 12 | 16.1 s | 25.7 s |

Times are from alert to verified fix. The slow runs before hedging were requests routed to a slower model path with long reasoning; hedging bounds that tail. Twelve runs is a small sample, so read the second row as "the tail got much shorter", not as a guarantee.

## Quick start

Requires **Node 22+**, **git**, and a **Fireworks API key**.

```bash
git clone https://github.com/mikemoulder/culprit.git && cd culprit
cp .env.example .env          # set FIREWORKS_API_KEY
npm install
npm start                     # builds the board, serves http://localhost:4300
```

Open http://localhost:4300, pick an incident, and press **Break production on purpose**. Culprit creates the shop repo, deploys it, sends traffic, breaks it, and starts investigating when the alert fires. The first run takes a little longer while the shop's history is created.

**From a terminal instead:**

```bash
npm run demo:reset
npm run demo:incident -- rounding     # or: currency, discount-null, red-herring
npm run investigate                   # investigates the latest alert, writes .culprit/reports/<alert>.json
```

**Tests:** `npm test` runs the hedging unit tests and the shop's own suite. `npm run typecheck` checks all three TypeScript packages.

### Configuration

| Variable | Needed | What it is |
|---|---|---|
| `FIREWORKS_API_KEY` | Yes | From the Fireworks dashboard. If unset and the `nexus` CLI is signed in, Culprit uses `nexus key export` |
| `CULPRIT_MODEL` | No | Defaults to `auto` (Nexus Auto) |
| `ANTHROPIC_API_KEY` | No | Forwarded as `x-anthropic-api-key` for routes that use Claude. Not used in the runs reported here |
| `GITHUB_TOKEN` | For PRs | Needs `repo` scope. Falls back to `gh auth token` |
| `DEMO_REMOTE` | For PRs | An empty GitHub repo you own, e.g. `https://github.com/you/ember-goods.git`. The demo force-pushes the shop's history to it so Culprit has somewhere to open PRs |

Without `DEMO_REMOTE`, everything works except **Open fix PR**; the board says why, and **Copy patch** gives you the verified diff.

## What is real, what is not

**Real:** the shop, its git history, its deploys and its traffic; the logs Culprit reads; every model call (live, through Nexus Auto); every test run (real `node --test` processes in real git worktrees); the pull request on GitHub.

**Staged:** the incidents are seeded by `scripts/demo.mjs`, so the commit authors (Priya, Sam, Lena, Marco) are fictional teammates. Their portraits are Unsplash photos used under the Unsplash License (`apps/board/public/people/CREDITS.md`). Deploys are the script restarting the shop at a new commit.

**Not built:** connectors to real log and deploy platforms (Culprit reads JSON-lines files today), alert sources other than the webhook, and support for test runners other than `npm test`.

## Limitations and next

- **Inputs.** Logs, deploys and alerts are read from files in a fixed shape (`packages/investigator/src/sources.ts`). Next: connectors for a log platform and a CI or deploy system.
- **Languages.** The sandbox runs JavaScript projects through `npm test`. The pipeline is not tied to JavaScript, but the runner is.
- **Bisect** walks a linear range of commits; merge-heavy histories need first-parent handling.
- **When reproduction fails**, Culprit reports lower confidence and says why rather than guessing, but it does not yet look for other kinds of evidence to make up for it.

## Repository

```text
packages/investigator   the investigation pipeline, sandbox, model client, GitHub PRs, CLI
packages/server         alert webhook, SSE stream, investigation store, demo trigger
apps/board              the live investigation board (React, Vite)
demo/shop               Ember Goods, the store that gets broken
scripts/demo.mjs        seed, break, deploy and send traffic to the shop
scripts/scenarios       the four incidents
scripts/reliability.sh  the reliability run
```

MIT licensed.
