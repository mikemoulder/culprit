# Culprit board: design decisions

> THESIS: A forensic instrument on a near-black ground. Neutral by default; four quiet colors
> carry meaning (failed, passed, running, needs a human), always beside an icon and a word. The
> proof rail is the signature, and the eye goes verdict, proof, fix, then the reasoning.

Revised for Brief 4 (2026-12-19). The earlier rule "strictly black and white" is replaced at the
owner's request: professional icons, color and animation where they carry meaning. Kept: the
near-black ground, Geist, the hairlines, the proof rail and the calm forensic tone.

## 1. Distill
- **What:** a live board that shows an incident being worked, with proof. Kind: **dashboard**
  (start inside the task; pair every answer with its evidence).
- **For:** the on-call engineer during an incident, and a judge watching a 3-minute video.
- **One action:** read the verdict, check the proof, take the fix (copy, bundle or PR).
- **Must feel:** forensic, calm, exact. **Never:** playful, neon, a landing page, a log console.

## 2. Signature
**The proof rail:** `parent ── suspect ── with fix`. Each node takes its real test result as it
lands. The guilty node carries the author's portrait and the failed color; the rail is the
summary, and the run list below it is the detail (what ran, where, how long, the failing
assertion).

## 3. Color (tokens in `src/styles.css`)
Neutral is the default for everything. Color appears only where it carries one of four meanings,
and never alone: the icon and the word stay beside it. No purple, neon, gradients or glow.

| Token | Value | Meaning | On ground `#0a0a0b` | On surface `#111113` | On raised `#17171a` |
|---|---|---|---|---|---|
| `--fail` | `#dc8b80` | test failed, guilty commit | 7.58 | 7.23 | 6.86 |
| `--pass` | `#7dbd98` | test passed, fix verified | 9.05 | 8.63 | 8.18 |
| `--run` | `#8fb0d8` | investigation running | 8.83 | 8.42 | 7.98 |
| `--human` | `#d4b170` | needs a human: inconclusive, correlated, stopped | 9.73 | 9.27 | 8.79 |
| `--ink` | `#ededed` | primary text | 16.90 | 16.11 | 15.28 |
| `--ink-2` | `#b4b4ba` | secondary text a person must read | 9.59 | 9.14 | 8.67 |
| `--ink-3` | `#8b8b91` | metadata only (times, counts) | 5.84 | 5.57 | 5.28 |
| `--control` | `#6b6b71` | borders of buttons and inputs (needs 3:1) | 3.74 | 3.56 | 3.38 |

Tints: `--*-tint` is the color at 12% over the ground (chips, rows); its own color on the tint
measures fail 6.57, pass 7.67, run 7.47, human 8.15. Tinted borders `--*-line` (60%) measure
fail 3.33, pass 3.81, run 3.78, human 4.04 on the ground. Diff rows are 13% over the code
surface: `--ink` on them is 13.36 (removed) and 13.06 (added); the `-`/`+` signs in color are 6.00
and 6.99. All text is at least 4.5:1; icons and control borders at least 3:1.

**The refusal is a correct result.** Inconclusive and correlated use `--human` with
`UserRoundSearch`, the words "Needs a human" nowhere replace the outcome name, and the next
checks sit right under it. Nothing about it uses the failed color.

Measured with the WCAG 2.x relative-luminance formula (sRGB).

## 4. Icons: Lucide 1.94, one size scale, one stroke
Sizes 14 (inline), 16 (section heads, nodes), 20 (verdict mark); stroke 1.75 everywhere. One
icon per meaning:

| Meaning | Icon | Where |
|---|---|---|
| Test passed, fix verified | `CircleCheck` | proof rail, run list, lobby, verdict |
| Test failed | `CircleX` | proof rail, run list, lobby |
| Guilty commit (proven cause) | `Fingerprint` | verdict mark, causes, timeline |
| Running | `LoaderCircle` (spins) | topbar, progress, causes being checked |
| Needs a human (inconclusive, correlated) | `UserRoundSearch` | topbar, verdict, lobby |
| Investigation stopped (model or sandbox failure) | `OctagonPause` | topbar, verdict, lobby |
| Server disconnected | `WifiOff` | banner |
| Cause supported | `CircleDot` | causes |
| Cause ruled out | `CircleMinus` | causes |
| Cause unknown | `CircleHelp` | causes, unknown evidence |
| Evidence for / against | `Check` / `X` (neutral, no circle) | evidence lines under a cause |
| Commit | `GitCommitHorizontal` | timeline, rail node with no result yet |
| Deploy | `Rocket` | timeline |
| First error | `TriangleAlert` | timeline |
| Error spike | `Activity` | timeline |
| Alert | `Siren` | timeline |
| Repro test | `FlaskConical` | proof section |
| Fix | `Wrench` | fix section |
| Why CI missed it | `FlaskConicalOff` | CI section |
| Check next | `ListChecks` | refusal next steps |
| Model routing | `Route` | footer |
| Model call | `Cpu` | footer per step |
| Download case file / copy patch / PR / back / start | `Download` / `Copy` / `GitPullRequestArrow` / `ArrowLeft` / `Play` | actions |
| Disclosure (turns 90° when open) | `ChevronRight` | why, model's summary, every run |

Cause types: neutral (`--ink-3`), 14px, inline before the type label, so they never compete with
the 16px status mark. The same icons mark the lobby's incident cards, so a person learns them once.

| Cause type | Icon | Lobby card |
|---|---|---|
| Code change | `FileCode` | Rounding refactor, Null discount code, Two commits one culprit |
| Config change | `SlidersHorizontal` | Config change |
| Dependency change | `Package` | |
| Input data (contributing condition) | `Database` | |
| Traffic volume | `Gauge` | |
| Infrastructure | `Server` | Payment provider outage |

No text glyphs as icons. Icon-only buttons have an `aria-label` and a tooltip.

## 5. Layout
```
1440  ┌ topbar: back · Culprit / service / env · incident title ········ status · timer ┐
      ├ case column (1fr)                               │ reasoning column (480)         │
      │ verdict: mark, outcome, commit, author, actions │ possible causes                │
      │ check next (refusals) · why                     │   proven / supported / unknown │
      │ proof rail → failing assertion → runs (details) │   ruled out by evidence        │
      │ fix: standard diff, full width, no wrapping     │ timeline                       │
      │ why CI missed it · repro test                   │                                │
      └ routing: step → served model · model time ··························· details ┘
1024  same two columns, reasoning 380
 ≤900 one column in reading order: verdict, proof, fix, causes, timeline; page scrolls,
      code scrolls inside its own box. No horizontal page scroll at 390.
```
While running, the verdict slot shows the step track and what is happening now.

The verdict leads with deterministic text only: the outcome, the commit, and `outcome.headline`
(or, with no suspect, the first recorded reason and the leading explanation marked not proven).
The model's prose sits behind a "Model's summary" disclosure, labelled as phrasing, not proof.
Actions: "Open fix PR" is primary only when a PR can be opened; otherwise "Copy patch" is primary,
the PR button is quiet and a sentence says what to connect. "Download case file" is always shown.

The proof rail shows "Running" nowhere: the events say when a run finished, not when one started.
A node waits ("Waiting for the test") until its result lands; the step header says what is
happening. A SHA appears on a node only once a run or the report names it.

## 6. Type
Geist 400/500, Geist Mono for SHAs, times and code. Floor for anything read during an incident:
14px body, 13px secondary in `--ink-2`; 12px only for metadata in `--ink-3`. Code 13px.
Sentence case, no uppercase labels, no eyebrows, no em dashes.

## 7. Motion
Only to explain a state change the user is watching, and only on a case that was running when it
was opened (or a replay). A finished case renders its final state at once.
- A cause changing status: the row is re-keyed by status, so it rises into its new group (260 ms)
  and its mark settles with a scale/opacity (260 ms).
- A proof-rail node resolving: its mark settles when its run lands (280 ms; 360 ms for the
  failing node, so the guilty commit reads as the heavier event).
- The verdict arriving: 320 ms rise, the guilty SHA settles inside it, and the diff rises with a
  120 ms offset so the eye goes to the commit first, then the fix. That offset is the only delay;
  it orders two things arriving together and never holds back a result.
- `transform` and `opacity` only, every animation under 400 ms, no library.
  The only loop is the running spinner. `prefers-reduced-motion` removes all of it.
The timer shows the real elapsed time and stops at the recorded duration.

## 8. States
Idle lobby · empty history · running · fix verified · cause confirmed without a fix · likely
cause, not proven · inconclusive with reason and next checks · stopped (model or sandbox failure,
with the error) · server disconnected · long commit titles (wrap, never truncate in the verdict).
Keyboard: every control reachable by Tab with a visible focus ring; arrow keys move between
scenarios; the runs list and "why" are native `<details>`; the routing details panel opens with
Enter and closes with Escape; code boxes and the reasoning column take focus so they scroll by key.

## 9. Critique log
Rounds 1–2 (2026-12-18, monochrome direction): 23/30, then 27/30; responsive was left at 1 by
decision (min-width 1200). Superseded by Brief 4; new rounds below.

Round 3 (2026-12-19, after the layout, motion and responsive commits). Shots at 1440, 1024, 768,
390 of the lobby, a running case, a verified case, a refusal and a cause confirmed without a fix.
- Weakest screen: running at 1440. The routing footer was missing: with no disconnect banner the
  main area fell into the banner's auto grid row and pushed the footer below the window. Fixed by
  keeping the banner slot; footer bottom measured at 900 of 900 and 768 of 768.
- Verified at 1440: actions beside the verdict squeezed the title into a narrow column and the
  diff sat below the fold. Actions moved under the verdict text, rail tightened; the diff now
  starts at about 760 px of 900.
- Phone: the diff's file header scrolled away with long lines, hiding the +/- counts; moved out
  of the scroll box. The portrait sat alone on a row; now beside the outcome.
- Horizontal overflow at 768 and 390 (the app grid sized to the diff's longest line): fixed with
  a `minmax(0, 1fr)` column; measured 0 px overflow on the lobby and three cases at all 4 widths.

Round 4 (taste skill look check, dashboard kind). Lobby: no findings. Verified board: one, the
disclosures' tap area at 390/320; now 44 px tall on phones. Reduced motion shows the final state.
Live checks: a verified case (16.0 s), a refusal (6.4 s) and a second verified case (24.7 s)
watched from the click to the verdict; the timer never ran backwards, ended on the server's
recorded duration, the verdict never showed while the server still reported running, and the
console had no errors.
