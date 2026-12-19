# Culprit on an outside project: object-inspect

Recorded 2026-12-19. Project: [inspect-js/object-inspect](https://github.com/inspect-js/object-inspect),
a zero-dependency npm library. Nothing was opened, filed or sent upstream; the repository was cloned
read-only.

## The regression (real)

- **Introduced:** `431bab2` "[New] add special handling for the global object" (2023-10-13), first
  released in **v1.13.0**. It compares `obj === global`, which throws
  `ReferenceError: global is not defined` wherever `global` does not exist (Cloudflare Workers,
  Vercel Edge).
- **Fixed upstream:** `d4d0965` "[Fix] Don't throw when `global` is not defined" (2024-06-21),
  released in v1.13.2.
- **Range investigated:** v1.12.3 → v1.13.0, 9 commits. Only `431bab2` touches `index.js`.
- **Suite blind spot:** the project's own suite passes on both releases (198 and 199 tests), so it
  did not catch the regression.

## What was staged

There is no production service. `object-inspect.mts` invents an edge function that logs request
objects with object-inspect, "deployed" v1.12.3 and then v1.13.0 at the tags' real commit dates.
Every log line comes from actually running that release's `index.js` in a fresh `vm` scope without
`global` (`edge-sim.cjs`), inside bubblewrap with no network:

- 30 calls on v1.12.3: all succeed.
- 30 calls on v1.13.0: all throw the real `ReferenceError`, with real stack frames into `index.js`.

The route, call count and timings are invented. The stack traces also contain a frame from the
staging harness itself; the model noticed it and proposed "the harness changed" as a hypothesis,
which the evidence then ruled out.

## Setup

- Test dependencies of v1.13.0 (tape and 10 helpers; 135 packages in all) installed with
  `npm install --ignore-scripts`, in a directory above the repository.
- Every test run (the repro tests, the baseline suite, the candidate fix and the clean recheck)
  happened in a fresh git worktree inside bubblewrap (`isolation: bwrap` on all 8 runs).
- Suite command from the alert: `tape 'test/*.js'`.
- Models: Fireworks `model: "auto"`, which served `deepseek-v4p1-flash-1214-ultrafast` and `glm-5p3`.

## Result (run 4, `results/object-inspect-run4.json`)

`verified_fix` in 16.8 s. **Confirmed `431bab2`**, which is correct.

- **Repro test** (written by the model): it deletes `globalThis.global` and calls `inspect({a: 1})`.
  It fails with `ReferenceError` on `431bab2` and on the deploy `f354848`, and passes on the parent
  `383fa5e`. All three results were repeated in fresh checkouts.
- **Fix:** look up the global object through `typeof globalThis` / `global` / `window` guards. On a
  clean checkout it passes the repro test and 200 tests: all 199 originals plus the repro.
- **Checked by hand, not by Culprit:** the patched v1.13.0 runs cleanly in the edge scope. It does
  the same thing as the upstream fix (guard the reference with `typeof`), written differently.

## Earlier runs, which failed or were wrong

1. **Run 1:** the cause was confirmed correctly in 11 s, but no fix was tested.
   - Every fix reply was cut off, because Culprit asked for whole files and `index.js` is over
     500 lines.
   - The report wrongly said "0 candidates changed files a fix may not touch".
   - Fixed by allowing search/replace edits and by counting unusable replies (`patch.ts`, `investigate.ts`).
2. **Run 2:** a fix was produced, but the gate refused it, wrongly saying the suite ran "1 test with
   the patch but 199 without".
   - The repro file is a `node:test` file inside `test/`, so tape's glob ran it too, and the output
     held two TAP summaries.
   - The gate failed closed, which is the right direction.
   - Fixed by counting every TAP stream (`countTests` in `proof.ts`).
3. **Run 3:** `verified_fix`, but the exported patch dropped the file's final newline (`fileAt`
   trimmed git output). Fixed, and the run was repeated as run 4.

## Reproduce

```bash
W=/var/tmp/culprit-outside/ws; mkdir -p $W && git clone https://github.com/inspect-js/object-inspect $W/repo
# test deps from v1.13.0's devDependencies, scripts disabled:
cd $W && npm init -y >/dev/null && npm install --ignore-scripts tape@^5.7.1 has-tostringtag for-each mock-property \
  has-symbols string.prototype.repeat make-arrow-function globalthis functions-have-names es-value-fixtures error-cause
cd - && npx tsx scripts/outside/object-inspect.mts $W
```

One recorded success is not a reliability figure, and model output varies between runs.
