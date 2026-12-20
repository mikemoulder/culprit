# Culprit

**When production breaks, Culprit finds the commit that did it and proves it with a test that fails on that commit and passes on its parent. It verifies a fix against your whole suite, and when no commit is to blame, it says so.**

[Quick start](#quick-start) · [On your own service](#on-your-own-service-npx-culprit-ai) · [Reliability](#reliability) · [The refusal](#when-no-commit-is-guilty) · [An outside project](#on-an-outside-project-object-inspect) · [Real fix PR](https://github.com/mikemoulder/ember-goods/pull/1)

![Culprit's verdict on a deploy with two commits: the guilty commit and its author, the claims it checked, and a proof rail showing the parent passing, the guilty commit failing and the fix passing](docs/media/verdict.png)

Built for the Fireworks Ultra-fast Buildathon (Indie track). Every model call goes through **Fireworks Nexus Auto** (`model: "auto"`), and the project was written with Claude Code connected through Nexus.

---

## The problem

It is 3am and checkout is failing. The on-call engineer has an alert, a wall of logs, and a deploy that shipped several commits by several people. CI was green. The next hour goes to reading diffs and guessing, and the guess that ends the incident is often "roll everything back", which also throws away the good commits.

Finding a suspicious diff is the easy part; any model can point at one. The hard part is **knowing**: being sure enough of the cause to act on it, and sure enough of the fix to ship it. Knowing when the deploy *isn't* the cause matters as much, because rolling back good code during an outage is its own incident.

## The proof

Culprit treats the incident as a case, and it does not report a cause it cannot prove.

1. **Scope the evidence to the alert.** Logs on the alert's route, grouped by error signature, and the deploys and commits since the last release that had traffic and none of these errors. If the previous release was already failing, Culprit walks back to the last clean one instead of clearing the new commits.
2. **Propose explanations.** The model proposes rival causes. Each card then states a fixed claim that Culprit can actually test, such as "A dependency manifest or lockfile changed in this deploy". The model's own wording appears under it, marked *not judged*.
3. **Check them deterministically.** Do the errors start exactly at the deploy? Did the commit touch a file in the failing stack? Did a config file or lockfile change? Did request volume move? Did calls to a dependency fail, and since when? Do the failing requests share an input value that succeeding ones lack? An input like that is labelled a *contributing condition*, never the cause.
4. **Reproduce.** The model writes a test. Culprit runs it in throwaway git worktrees inside bubblewrap, with no network. It only counts as proof if it **fails on the suspect commit with the production error and passes on its parent**.
5. **Bisect** with that test when more than one commit survives.
6. **Fix and verify.** A fix only counts if the repro test passes **and the full existing suite still passes**, rechecked on a clean checkout. The patched tree's hash is recorded.
7. **Say why CI missed it.** Culprit finds the existing test that came closest and quotes the lines that let the change through, such as a one-cent tolerance or a stubbed gateway. It only says what the test code shows.
8. **Hand it over.** One download per case holds a postmortem, a manifest with full revision IDs and the output of every proof run, the patch, and a `verify.sh` that checks the proof in a plain clone without Culprit. Culprit can open a pull request (it never merges) and, when a webhook URL is set, posts the outcome to Slack or Discord.

**Fix verified** means all of the above held. Anything less is reported as exactly that: *Cause confirmed* (proven, but no fix passed), *Likely cause, not proven*, or *Inconclusive* (no cause confirmed), each with its reasons and the next check to make.

### When no commit is guilty

![Culprit declining to blame a deploy during a payment provider outage: inconclusive, no commit confirmed, the failing dependency named as the leading explanation, no fix offered](docs/media/refusal.png)

In the *payment provider outage* incident, the payment provider (a separate process) starts returning 503s while the previous release is still serving, and a harmless checkout change ships moments later. The errors line up with the deploy, so a tool that always blames a commit would blame this one.

Culprit finds the errors already present on the previous release and the failed calls to payments starting before the deploy. It confirms no commit, offers no fix or PR, names the failing dependency as the leading explanation (supported, not proven), and lists what to check next.

### On an outside project: object-inspect

Culprit also ran on [inspect-js/object-inspect](https://github.com/inspect-js/object-inspect), a widely used npm library, against a **real, historical regression**: commit `431bab2` (v1.13.0, 2023) made it throw `ReferenceError: global is not defined` on edge runtimes. The project's own suite passes on both the good and the broken release (198 and 199 tests).

- **Real:** the repository, its history, the regression, its `tape` suite, and every model call and test run (all in bubblewrap).
- **Staged:** there is no production service. A small harness invents an edge function that "deploys" v1.12.3 and then v1.13.0, and runs each release's real `index.js` in a scope without `global` to produce the logs. The route, call counts and timings are invented.
- **Result on the final code** (run 5, commit `e3e591c`): fix verified in 17.9 s. Culprit confirmed `431bab2` with a test that fails on it and passes on its parent, and a fix that passes all 200 tests (the 199 originals plus the repro). Run 4, before this round of changes, gave the same answer in 16.8 s.
- **Not hidden:** runs 1 to 3 failed or were wrong, and each failure led to a fix in Culprit. Two recorded successes are not a reliability figure. The write-up and reproduction steps are in [`scripts/outside/RESULT.md`](scripts/outside/RESULT.md).

Nothing was opened, filed or sent upstream.

## Five incidents to break on purpose

The demo ships a small store, **Ember Goods** (`demo/shop`, no dependencies, 17 tests), and five ways to break it. In the four guilty cases CI passes on the bad code, because the tests are loose in a realistic way, and production fails.

![Start page: pick one of five incidents, with recent cases and their outcomes](docs/media/lobby.png)

| Scenario | What ships | The right answer |
|---|---|---|
| Rounding refactor | Pricing moves from integer cents to float dollars; the tests allow a one-cent tolerance and stub the gateway | The refactor commit, fix verified |
| Config change | The store currency becomes overridable, with a lowercase `'usd'` default the gateway rejects | The config commit, proven by its test. The config card stays *supported*, because a changed file alone proves nothing |
| Null discount code | A null discount code from mobile crashes about one checkout in seven | The commit, with the null input as a contributing condition |
| Two commits, one culprit | The null-discount bug ships beside a catalog rename that touches the failing request path | Bisect clears the rename with the test and confirms the bug |
| Payment provider outage | A harmless change ships during a provider outage | No commit confirmed, no fix, the failing dependency named |

Scenario sources: `scripts/scenarios/*.mjs`. Each is a real commit to a real git repo, deployed and hit with real traffic, which writes the logs Culprit reads. The authors (Priya, Sam, Lena, Marco) are fictional; their portraits are Unsplash photos used under the Unsplash License (`apps/board/public/people/CREDITS.md`).

## Reliability

`scripts/reliability.sh N` resets the shop, breaks it, and runs a full investigation for every scenario N times. It checks each answer against a truth file written by the seeding script, which the investigator never reads. A guilty scenario counts as correct only when Culprit **confirmed exactly the guilty commit**. The outage counts as correct only when it **confirmed nothing and offered no fix**.

**Current version, `733397a` (2026-12-20), 5 runs per scenario, 25 in all:**

| Scenario | Correct | Wrong | Outcome | Median | Slowest |
|---|---|---|---|---|---|
| Rounding refactor | 5 of 5 | 0 | Fix verified, right commit | 23.6 s | 34.1 s |
| Config change | 5 of 5 | 0 | Fix verified, right commit | 11.5 s | 14.1 s |
| Null discount code | 5 of 5 | 0 | Fix verified, right commit | 10.9 s | 11.7 s |
| Two commits, one culprit | 5 of 5 | 0 | Fix verified, right commit | 12.9 s | 13.5 s |
| Payment provider outage | 5 of 5 | 0 | Correct refusal: nothing confirmed, no fix | 4.3 s | 5.0 s |
| **All** | **25 of 25** | **0** | 20 correct verdicts, 5 correct refusals | **11.5 s** | **34.1 s** |

Times run from the alert to the outcome. The 20 verified fixes alone have a median of **11.7 s**; the 11.5 s overall figure includes the faster refusals. Every guilty run was confirmed with high cause confidence; every refusal ended inconclusive with low confidence. Retries, counted as model calls: each verified run made one fix call. Each made one repro call except two rounding runs: run 1 made 2 (its first answer came back truncated and was asked again), and run 3 made 4 (a hedged first attempt, then a second attempt, itself retried after truncation). Those two are the slowest runs, at 30.7 s and 34.1 s. The machine has 2 cores; the load average was 0.71 when the run started and 1.25 at the end. Nexus served three models across the 94 model calls: `deepseek-v4p1-flash-1214-ultrafast` 72, `glm-5p3` 20, `glm-5p3-flash` 2. The raw table is [`docs/reliability/2026-12-20-733397a.tsv`](docs/reliability/2026-12-20-733397a.tsv). This is one batch of 25 runs on scenarios built for the demo, not a guarantee. It measures the version with suffix path mapping, *unknown* instead of *eliminated* when the failing path is not fully known, and `require()`/dynamic-import following.

Earlier result: `ff6603e` (2026-12-19), before those changes, also 25 of 25, median 11.9 s ([table](docs/reliability/2026-12-19-ff6603e.tsv)).

Older measurements, kept with the version they measured (four scenarios, before the outage case existed). Neither run recorded a commit, so the version is stated from file times. Raw tables: [`before`](docs/reliability/2026-12-18-before-hedging.tsv), [`after`](docs/reliability/2026-12-18-after-hedging.tsv).

| Version | Runs | Right commit | Fix verified | Median | Slowest |
|---|---|---|---|---|---|
| Before hedging: uncommitted work on top of `66510a0`, 2026-12-18 19:51 UTC | 20 (5 per scenario) | 20 | 20 | 16.0 s | 85.6 s |
| After hedging: the working tree committed as `2a33944` at 20:00, run finished 19:58 UTC | 12 (3 per scenario) | 12 | 12 | 16.05 s | 25.7 s |

## How it works

```mermaid
flowchart TB
  src["Alert: webhook, Sentry issue alert, or the demo"]
  reg["Service registry<br/>culprit.services.json"]
  server["HTTP API, SSE stream, case store<br/>packages/server"]
  board["Live investigation board<br/>apps/board"]
  nexus["Fireworks Nexus Auto<br/>model: auto"]
  out["Evidence bundle, PR, Slack or Discord"]
  subgraph inv["packages/investigator"]
    direction TB
    g["1. Scope logs, deploys, commits<br/>sources.ts, investigate.ts"] --> h["2. Propose explanations<br/>model"]
    h --> c["3. Check claims<br/>claims.ts, deterministic"]
    c --> r["4. Repro test on suspect and parent<br/>sandbox.ts, bubblewrap"]
    r --> b["5. Bisect<br/>bisect.ts"]
    b --> f["6. Fix, suite, clean recheck<br/>patch.ts, proof.ts"]
    f --> rep["7. Outcome, why CI missed it<br/>proof.ts, ci.ts"]
  end
  src --> server
  reg --> server
  server --> g
  h & r & f & rep -. "model calls" .-> nexus
  server -- "events" --> board
  rep --> out
```

| Part | What it does | Where |
|---|---|---|
| Investigator | The pipeline above; emits typed events as it goes | `packages/investigator/src/investigate.ts` |
| Claims | The fixed, testable claim per card; the model's wording kept as an unjudged note | `packages/investigator/src/claims.ts` |
| Outcome | Decides *Fix verified*, *Cause confirmed*, *Likely cause, not proven* or *Inconclusive*, with reasons | `packages/investigator/src/proof.ts` |
| Sandbox | One git worktree per revision, run in bubblewrap with no network, with per-run timeouts | `packages/investigator/src/sandbox.ts` |
| Patches | Whole-file or search/replace edits, limited to production files the guilty commit changed or the failing stack runs through; tests and runner config are off limits | `packages/investigator/src/patch.ts` |
| Why CI missed it | Finds the closest existing test and the tolerance or stub that let the change through | `packages/investigator/src/ci.ts` |
| Evidence bundle | Postmortem, manifest, run outputs, patch and `verify.sh`, with secrets and local paths removed | `packages/investigator/src/bundle.ts` |
| Model client | Fireworks client, served-model capture, truncation and invalid-JSON retries, hedged requests | `packages/investigator/src/llm.ts` |
| GitHub | Pull request with the case as its description; first checks that the branch shares history with the remote | `packages/investigator/src/github.ts` |
| Server | Alert and Sentry intake, request checks, case store and archive, SSE with replay, bundle download, notifications | `packages/server/src/` |
| Board | Timeline, claims ruled in and out, the proof rail, the fix, why CI missed it, model activity per step | `apps/board/src/components/Board.tsx` |

## Fireworks Nexus

| How it is used | Where |
|---|---|
| Every model call uses `model: "auto"` against `https://api.fireworks.ai/inference/v1`, so Nexus Auto picks the model per request | `packages/investigator/src/llm.ts` |
| The served model is read from the `x-firerouter-served-model` response header and recorded per call, with tokens, latency, finish reason and trace ID | `packages/investigator/src/llm.ts` |
| The board shows it per step: click **Nexus Auto routing** for served model, calls, retries, hedges, model time, tokens, test runs and test time | `apps/board/src/components/Board.tsx`, `packages/investigator/src/activity.ts` |
| The project was built with Claude Code connected through Nexus (`nexus claude`) | Usage screenshots are in the submission |

One investigation asks different kinds of questions: propose explanations (reasoning), write a failing test and a fix (code), and summarize (short prose). Nexus routes each call independently, and the split is not fixed. In the 25-run benchmark above, `deepseek-v4p1-flash-1214-ultrafast` served 72 of 94 calls. `glm-5p3` served 20: 10 of the 25 calls proposing explanations, 6 repro-test calls and 4 fix calls. `glm-5p3-flash` served 2 summaries. Because routing varies, Culprit records what was served on every call rather than assuming it. In the verified currency case shown on the board, the four model calls took 7.8 s of a 12.8 s investigation, and the rest was test runs. No savings figure is shown, because none was measured.

**Model settings**, for reproducing these results:

| Call | max_tokens | temperature | Hedge after |
|---|---|---|---|
| Propose explanations | 4,000 | 0.2 | 9 s |
| Write repro test | 8,000 | 0.2 (hedge lane 0.5) | 15 s |
| Write fix | 10,000 | 0.2 (hedge lane 0.5) | 15 s |
| Summary | 2,000 | 0.2 | none |

A reply cut off at `max_tokens` is retried once with double the budget, and a reply that is not valid JSON is retried once. **Hedging:** if a call is still running after the delay above, a second lane starts in parallel and the first usable result wins. No `reasoning_effort` is set, because Nexus uses it as a routing signal and we leave routing to Nexus.

## Quick start

Requires **Node 22+**, **git** and a **Fireworks API key**. On Linux, **bubblewrap** (`apt install bubblewrap`) isolates test runs; without it, see [Sandbox](#sandbox).

```bash
git clone https://github.com/mikemoulder/culprit.git && cd culprit
cp .env.example .env          # set FIREWORKS_API_KEY
npm install
npm start                     # builds the board, serves http://127.0.0.1:4300
```

Open http://127.0.0.1:4300, pick an incident and press **Break production**. Culprit creates the shop repo, deploys it, sends about 30 s of traffic, breaks it, and starts investigating when the alert fires.

**From a terminal instead:**

```bash
npm run demo:reset
npm run demo:incident -- red-herring  # or: rounding, currency, discount-null, payment-outage
npm run investigate                   # investigates the latest alert, writes .culprit/reports/<alert>.json
```

**Checks:** `npm test` runs the investigator, server and shop tests; the end-to-end tests use a scripted model, so no key is needed. `npm run typecheck` checks all three TypeScript packages.

### On your own service: `npx culprit-ai`

The same engine ships as the npm package [`culprit-ai`](https://www.npmjs.com/package/culprit-ai) ([its README](packages/culprit-ai/README.md)). Inside the service's repository, with logs and deploy records as JSON lines:

```bash
npx culprit-ai demo        # one made-up incident in a temp folder, to see it work
npx culprit-ai investigate --logs app.jsonl --deploys deploys.jsonl --title "Checkout failing" --check -- npm test
npx culprit-ai investigate --logs app.jsonl --deploys deploys.jsonl --title "Checkout failing" -- npm test
```

`--check` validates the inputs before any model call and names the file, the line and the fix for each problem. Exit codes: 0 cause proven, 3 no cause confirmed, 2 bad input, 1 failure. Your repository is only read: Culprit works in a private clone in the system temp folder. Model-written tests run in bubblewrap, and without it the command refuses unless you pass `--allow-unsandboxed`. Log excerpts, diffs and source files are sent to Fireworks. The API is `import { investigate } from 'culprit-ai'`. Write `npx culprit-ai`, not `npx culprit`: an unrelated package has that name.

### Checking a case without Culprit

On a finished case, the download button (or `GET /api/investigations/<id>/bundle`) gives `culprit-<id>.tar.gz`:

```text
postmortem.md   impact, timeline, cause, what was checked, fix, why CI missed it, prevention
manifest.json   full revision IDs, commands, test counts and failures for every proof run
runs/           the output of each proof run
repro/          the repro test
fix.patch       the verified patch
verify.sh       the check
```

From inside a clone of the service's repository, run `bash /path/to/culprit-<id>/verify.sh`. It works in a temporary git worktree, removed on exit, so your working tree and uncommitted changes are never touched. There it runs the repro test on the parent, the guilty commit and the deploy, applies `fix.patch`, compares the tree hash with the verified one, and runs the repro test and the full suite. It exits 0 when every check passes, 1 when one fails, and 2 when part of the proof was left out of the bundle (a repro test or patch that contained something path- or secret-shaped is left out rather than shipped altered). For a refusal, `bash verify.sh <service log file>` checks the log evidence and runs no project code.

**`verify.sh` runs code without a sandbox:** the repro test, which a model wrote, and the project's own suite. Read `repro/` before you run it.

## Configuration

### Environment

| Variable | Needed | What it is |
|---|---|---|
| `FIREWORKS_API_KEY` | Yes | From the Fireworks dashboard. If unset and the `nexus` CLI is signed in, Culprit uses `nexus key export` |
| `CULPRIT_MODEL` | No | Defaults to `auto` (Nexus Auto) |
| `GITHUB_TOKEN` | For PRs | `repo` scope. Falls back to `gh auth token` |
| `DEMO_REMOTE` | For PRs | An empty GitHub repo you own. **Seeding force-pushes the shop's history to it**, so leave it empty unless that is what you want |
| `SENTRY_CLIENT_SECRET` | For Sentry | The Client Secret of your Sentry integration, which signs its webhooks |
| `CULPRIT_NOTIFY_URL` | No | A Slack or Discord incoming webhook URL; each finished case is posted there (https only) |
| `CULPRIT_PUBLIC_URL` | No | Base URL for links in notifications. Default `http://127.0.0.1:<PORT>` |
| `CULPRIT_SERVICES` | No | Path to the service registry. Default `culprit.services.json` |
| `CULPRIT_SANDBOX` | No | `env` turns off bubblewrap |
| `CULPRIT_ALLOWED_HOSTS`, `CULPRIT_ALLOWED_ORIGINS` | No | Extra host names and origins to accept, comma separated (see [Security](#security)) |
| `PORT`, `HOST` | No | Default `4300` on `127.0.0.1` |
| `ANTHROPIC_API_KEY` | No | Forwarded as `x-anthropic-api-key` for routes that use Claude. Not used in any run reported here |

### Service registry

Alerts name a service, and everything else comes from `culprit.services.json`, so a caller can't point Culprit at an arbitrary path or command:

```json
{
  "services": {
    "ember-goods": {
      "repo": ".culprit/demo/shop",
      "logs": { "file": ".culprit/demo/logs/shop.jsonl" },
      "deploys": { "file": ".culprit/demo/deploys.jsonl" },
      "testCommand": ["npm", "test", "--silent"],
      "sentryProjects": ["ember-goods"]
    }
  }
}
```

Logs and deploys are JSON lines. A request log line has `ts`, `level`, `release`, `route`, `status` and, on failure, an `error` with `name`, `message` and `stack`. Calls to a dependency are logged with `event: "upstream"`. A deploy line has `ts`, `sha` and `env`.

An alert is `POST /api/alerts` with `id`, `service`, `ts`, `title`, `release`, and optionally `signal` (`route`, `errorRate`, `threshold`, `window`) and `signature`. Bodies are capped at 64 KiB. The end of the evidence window is set by the server when the alert arrives, not by the caller.

### Sentry

1. In Sentry, create an internal integration whose webhook URL is `https://<your host>/api/sentry/webhook`, with alert-rule actions enabled. Put its **Client Secret** in `SENTRY_CLIENT_SECRET`.
2. Add the Sentry project slug to the service's `sentryProjects` in the registry.
3. Choose the integration as the action of an issue alert rule.

Culprit checks the `Sentry-Hook-Signature` (HMAC-SHA256 of the raw body), accepts issue alerts (`event_alert`), maps the project slug to a service, and takes the event's release and error signature. The server binds to loopback, so reaching it from Sentry needs a tunnel or proxy whose host name is listed in `CULPRIT_ALLOWED_HOSTS`. This path is tested with signed sample payloads (`packages/server/src/sentry.test.ts`), not against a live Sentry account.

### Sandbox

Each test run happens in its own git worktree at the exact revision, inside **bubblewrap**. The filesystem is read-only except for the checkout, `/tmp` and home are empty, and there is no network and no shared PID or IPC namespace. Culprit checks once that bubblewrap starts. If it doesn't (bubblewrap missing, or unprivileged namespaces disabled), or with `CULPRIT_SANDBOX=env`, runs fall back to a plain child process whose environment is only `PATH`, a throwaway `HOME` and a few test settings, so API keys never reach test code. That fallback is **not isolation**. Every run records which mode it used (`isolation: bwrap | env`, in the bundle's manifest and run files).

The worktrees live in the temp folder, so Culprit needs some room there: about 20 MB for a small repository, more for a big one (the test suite needs about the same). Set `TMPDIR` to move them, for example `TMPDIR=/var/tmp/culprit-tmp`. The `culprit-ai` CLI checks this before it starts (`--check` shows the temp folder) and stops with the folder and the error code when there is no room.

### Security

The server binds to `127.0.0.1`. Every request must name a loopback host (or one in `CULPRIT_ALLOWED_HOSTS`), which defeats DNS rebinding. State-changing requests from another site's page (a cross-site `Origin` or `Sec-Fetch-Site`) are refused, because binding to loopback does not stop a page in your browser from posting to it. Bundles and notifications remove known secret patterns and local paths.

## Known limits

- **Inputs are files.** Logs and deploys are JSON lines in the shape above; there are no connectors to log or deploy platforms yet. Sentry is the one live alert source, and it has not been tested against a real account.
- **Project shapes.** Tested shapes (with a scripted model) are CommonJS or ES modules, code in `lib/`, `src/` or the repository root, and monorepos with `packages/<name>/src` deployed under another folder. Stack frames are matched to the files tracked at the failing release by the longest path suffix. When a frame cannot be mapped (built output such as `dist/` without source maps, two files with the same name deployed flat, no stack at all), the failing path is *unknown* and no commit is ruled out for it.
- **The repro runner is Node's.** Repro tests run with `node --test`; the suite command is configurable. Other languages would need their own repro runner.
- **Bisect** walks a linear range; merge-heavy histories need first-parent handling.
- **Only code changes can be confirmed.** Config, dependency, traffic, input and infrastructure claims can be supported or eliminated by evidence but not proven, so a cause outside the repository ends as *Inconclusive*, with the leading explanation.
- **The input check needs input shapes in the logs.** The demo shop logs each request's field types (no values); a service that doesn't log them gets no input card.
- **PRs need shared history.** If the remote's history was rewritten since the case (for example by reseeding the demo mirror), the PR button is off and says why; the bundle and patch still work.
- **The outside-project result is two recorded runs** on a staged edge function, not a reliability figure.

## Repository

```text
packages/investigator   pipeline, claims, sandbox, patches, outcome, CI gap, bundle, model client, GitHub, CLI
packages/server         intake, Sentry, request checks, case store and archive, SSE, notifications
apps/board              the live investigation board (React, Vite)
demo/shop               Ember Goods, the store that gets broken
scripts/demo.mjs        seed, break, deploy and send traffic to the shop
scripts/gateway.mjs     the payment provider, a separate process with ok, error and timeout modes
scripts/scenarios       the five incidents
scripts/outside         the object-inspect run and its write-up
scripts/reliability.sh  the reliability run
```

MIT licensed.
