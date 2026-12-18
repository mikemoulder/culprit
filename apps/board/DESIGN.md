# Culprit board: design decisions

> THESIS: A forensic instrument in black and white. Value, not color, carries meaning; the
> brightest thing on screen is always the proof.

## 1. Distill
- **What:** a live board that shows an incident being solved, with proof.
- **For:** the on-call engineer at 3am, and a judge watching a 3-minute video.
- **One action:** read the verdict, then open the fix PR.
- **Mechanism:** evidence → hypotheses eliminated → a test that fails on the guilty commit and passes on its parent → a fix that passes everything.
- **Must feel:** forensic, calm, exact. **Never:** playful, dashboard-y, neon.
- **Proof the screen shows:** real test runs (FAIL/PASS with durations), real diffs, the real model that served each step.

## 2. Signature
Candidates: commit rail · evidence board with string · courtroom verdict · ECG trace · **proof rail**.
**Winner: the proof rail.** A horizontal git line, `parent ── guilty ── fix`. Each node gets its test result as it lands: the parent PASS, the guilty commit FAIL (inverted: the brightest block on screen, with the author's portrait), the fix PASS. It is the product's own data, and it reads in one glance with the sound off.

## 3. Direction
Dark monochrome instrument (luminous-dark dials, **no tint**). Strictly black and white per the user's direction.
| Dial | Setting |
|---|---|
| Ground | `#0A0A0B`, never pure black |
| Surfaces | one tonal step (`#111113`), hairlines `rgba(255,255,255,0.08)`; no shadows |
| Type | Geist 400/500 + Geist Mono 400/500 (self-hosted, OFL) |
| Corners | 10 panels, 6 chips, pill buttons |
| Meaning by value | FAIL = inverted chip (near-white fill, black text). PASS = hairline chip with check. Eliminated = 40% opacity + strike. Confirmed = full white + filled marker |
| Icons | Lucide, 1.5 stroke, 14–16px |
| Motion | rows enter once (180ms opacity/translate), timer ticks, a single live pulse. `prefers-reduced-motion` gets final states |

## 4. Layout at 1440×900 (no page scroll; panels scroll)
```
┌ header 56: ◆ Culprit / ember-goods / production · incident title ······ ● Investigating  00:14.2 ┐
├ verdict band 112: step progress → becomes verdict (portrait, commit, confidence, Open fix PR)   ┤
├ timeline 300 │ hypotheses (flex)                     │ proof 460: rail, runs, repro test, diff ┤
└ model routing strip 40: Nexus Auto · step → served model · ms · tokens ··········· totals ┘
```

## 5. Copy
Sentence case, no exclamation marks, no em dashes. Headings are claims where possible ("Eliminated by evidence"). Numbers are tabular mono.

## 6. Tokens
See `src/styles.css` `:root`. No value outside the tokens.

## 7. Pre-mortem
- Wince 1: three equal grey columns read as a template. Fix: the verdict band and the proof rail outrank everything by value.
- Wince 2: code panels as gray soup. Fix: monochrome syntax by weight and value (keywords bright, strings mid, comments faint).
- Wince 3: model ticker looks like logs. Fix: it is a single quiet strip with totals, not a console.
- Screenshot sentence: *"A black board where the only bright block is the commit that broke checkout, with its author's face and the failing test beside it."*

## 8. Critique log
(rounds recorded below)
### Round 1 (1440×900, live run)
Identity 2 · hierarchy 3 · type 3 · color 3 · layout 2 · surfaces 3 · signature 2 · copy 2 · motion 2 · responsive 1 = 23/30. slop-check: 0 fail, 1 warn (false positive: two imports of the same icon set).
Fixes: progress detail text mismatched the running step; timeline sorted by string (commit after first error); code lines clipped; lobby history panel too tall.

### Round 2
Identity 3 · hierarchy 3 · type 3 · color 3 · layout 3 · surfaces 3 · signature 3 · copy 3 · motion 2 · responsive 1 = 27/30.
Fix: verified diff moves above the repro test once the verdict lands (payoff above the fold).
Responsive stays at 1 by decision: an on-call desktop tool recorded at 1440×900; the app sets min-width 1200. Not tested below that.
