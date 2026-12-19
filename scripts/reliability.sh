#!/usr/bin/env bash
# Runs every demo scenario N times from a clean state and records whether Culprit
# confirmed the right commit, its outcome, whether the fix verified on a clean checkout, and model attempts.
# Run it with DEMO_REMOTE= (empty) so seeding never force-pushes the public mirror.
# Usage: scripts/reliability.sh [runs-per-scenario] [scenario...]
set -u
cd "$(dirname "$0")/.."
N="${1:-5}"; shift || true
SCENARIOS=("${@:-rounding currency discount-null red-herring}")
declare -A EXPECT=(
  [rounding]="refactor(pricing): compute totals in dollars for readability"
  [currency]="config: allow overriding store currency via env for EU launch"
  [discount-null]="discounts: normalize codes from mobile clients"
  [red-herring]="discounts: normalize codes from mobile clients"
)
OUT=.culprit/reliability.tsv
printf "scenario\trun\tcorrect\toutcome\tcause_confidence\tfix_verified\tseconds\trepro_attempts\tfix_attempts\tmodels\n" > "$OUT"
for sc in ${SCENARIOS[@]}; do
  for i in $(seq 1 "$N"); do
    node scripts/demo.mjs reset
    HEALTHY_SECONDS=4 PRE_SECONDS=3 POST_SECONDS=7 node scripts/demo.mjs incident "$sc" > /dev/null 2>&1
    id=$(tail -1 .culprit/demo/alerts.jsonl | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
    npx tsx packages/investigator/src/cli.ts > ".culprit/reliability-$sc-$i.log" 2>&1
    python3 - "$sc" "$i" "${EXPECT[$sc]}" ".culprit/reports/$id.json" >> "$OUT" <<'PY'
import json, sys, collections
sc, i, expect, path = sys.argv[1:]
try:
    r = json.load(open(path))
except Exception as e:
    print(f"{sc}\t{i}\tERROR\t-\t-\t-\t-\t-\t-\t{type(e).__name__}"); sys.exit()
calls = r.get('llmCalls', [])
repro = sum(1 for c in calls if c['purpose'].startswith('write repro test'))
fix = sum(1 for c in calls if c['purpose'].startswith('write fix'))
models = collections.Counter(c['servedModel'] for c in calls)
o = r.get('outcome') or {}
# Correct only when the gate confirmed the expected commit; a matching suspect that is not proven does not count.
correct = 'yes' if o.get('confirmedSha') and r.get('suspectSubject') == expect else 'NO'
print("\t".join([sc, i, correct, o.get('status', '-'), o.get('causeConfidence', '-'),
    'yes' if o.get('fixReadiness') == 'verified' else 'no', f"{r['durationMs']/1000:.1f}", str(repro), str(fix),
    ",".join(f"{m}x{n}" for m, n in models.items())]))
PY
    tail -1 "$OUT"
  done
done
