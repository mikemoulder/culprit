# culprit-ai

Finds the commit that broke a Node.js service and proves it: Culprit writes a test that **fails on that commit and passes on its parent**, then checks a fix against that test and your whole suite on a clean checkout. When it cannot prove a cause, it says so and lists what to check next.

```sh
npx culprit-ai investigate --logs app.jsonl --deploys deploys.jsonl --title "Checkout failing" -- npm test
```

Installed in a project (`npm install --save-dev culprit-ai`), the command is `culprit` or `culprit-ai`. Without installing, always write `npx culprit-ai`: `npx culprit` would fetch an unrelated package of that name.

To see it work first, `npx culprit-ai demo` builds a small made-up shop with a bug planted in its last deploy, in a temp folder, and investigates it for real (it needs the key and bubblewrap too).

Run it inside the service's git repository (or pass `--repo`). The test command goes after `--` and is run without a shell. `--check` checks the inputs and stops before any model call. `--json` prints only the report on stdout. Every run writes a case file (postmortem, proof runs, repro test, patch, and a `verify.sh` that checks the result with git and Node only) and prints where it is. `npx culprit-ai --help` lists every option.

## Inputs (JSON lines)

Logs: `ts`, `release` (the deployed commit SHA, 7+ characters), and for requests `route` and `status`. Errors need `name`, `message` and ideally `stack`.

```json
{"ts":"2026-12-20T10:01:02Z","release":"42faafe","route":"POST /checkout","status":201}
{"ts":"2026-12-20T10:01:03Z","release":"42faafe","route":"POST /checkout","status":500,"error":{"name":"TypeError","message":"Cannot read properties of null","stack":"TypeError: ...\n    at quote (/srv/app/src/checkout.js:12:9)"}}
```

Deploys: when each commit went live.

```json
{"ts":"2026-12-20T09:40:00Z","sha":"bc2e8d0"}
{"ts":"2026-12-20T09:58:00Z","sha":"42faafe"}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Cause proven |
| 3 | No cause confirmed. A valid answer: the reasons and next checks say why |
| 2 | Bad input. Nothing ran; each message names the file, the line and the fix |
| 1 | Failure: the investigation could not finish |

## API

```ts
import { investigate, writeCaseFile } from 'culprit-ai';

const result = await investigate({ logs: 'app.jsonl', deploys: 'deploys.jsonl', title: 'Checkout failing', test: ['npm', 'test'] });
console.log(result.report.outcome.headline);
writeCaseFile('./case', result.caseFile);
```

`checkInputs` runs the same checks as `--check`. Errors in the input throw `InputError` with a `problems` list.

## What it sends, and safety

- It calls Fireworks AI (model `auto`) with `FIREWORKS_API_KEY` and sends **log excerpts, commit messages and diffs, and source and test files** from the repository. Whether a cause is proven is decided from test runs on your machine, not by the model. The key is never printed.
- It runs test code a model wrote, inside [bubblewrap](https://github.com/containers/bubblewrap) (no network, home folders hidden, read-only filesystem except the checkout). Where bubblewrap cannot start, it refuses unless you pass `--allow-unsandboxed` (API: `allowUnsandboxed: true`).
- Your repository is only read. Culprit works in a private clone in the system temp folder; your working tree, branch, index and worktree list do not change, also after Ctrl+C. Your `node_modules` folder, if present, is used read-only for every commit.
- It needs some room in the temp folder for that clone and its test checkouts: about 20 MB for a small repository, more for a big one. Set `TMPDIR` to put them elsewhere (for example `TMPDIR=/var/tmp/culprit-tmp`). `--check`, and every investigation before it starts, writes a 32 MB probe there and stops with the folder and the error code when there is no room.

## Limits

Node.js services, tested on Linux. It runs on your machine; it is not a hosted service. Version 0.1.1.

- **Project shapes the tests cover:** CommonJS or ES modules; code in `lib/`, `src/` or the repository root; monorepos with `packages/<name>/src` deployed under another folder. Stack frames are matched to the files tracked at the failing release by the longest path suffix, so the deployed folder does not have to match the repository.
- **Ends as unknown, never as a cleared commit:** a stack in built output (`dist/`) without source maps, two files with the same name deployed flat, or an error logged without a stack. Culprit says the failing path cannot be mapped and tells you what to log.
- Repro tests are JavaScript run with Node's built-in test runner (`node --test`); TypeScript sources must be loadable by Node 22 for a repro test to call them. Your own suite can use any command, but it must pass in a clean checkout: on Node 22, `node --test spec/` with a folder fails, so use a pattern such as `node --test "spec/*.test.js"`.

MIT licensed. Source: <https://github.com/mikemoulder/culprit>.
