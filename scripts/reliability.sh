#!/usr/bin/env bash
# Runs every demo scenario N times from a clean state and records whether Culprit got it right:
# for a guilty commit, it must confirm exactly that SHA; for an innocent deploy, it must confirm
# nothing and propose no fix (a correct refusal). The expected SHA comes from .culprit/truth.jsonl,
# written by demo.mjs when it seeds the incident; the investigator never reads that file.
# Run it with DEMO_REMOTE= (empty) so seeding never force-pushes the public mirror.
# Usage: scripts/reliability.sh [runs-per-scenario] [scenario...]
set -u
cd "$(dirname "$0")/.."
N="${1:-5}"; shift || true
SCENARIOS=("${@:-rounding currency discount-null red-herring payment-outage}")
OUT=.culprit/reliability.tsv
printf "scenario\trun\tcorrect\tkind\toutcome\tcause_confidence\tfix_verified\tseconds\trepro_attempts\tfix_attempts\tmodels\n" > "$OUT"
for sc in ${SCENARIOS[@]}; do
  for i in $(seq 1 "$N"); do
    node scripts/demo.mjs reset
    HEALTHY_SECONDS=4 PRE_SECONDS=3 POST_SECONDS=7 node scripts/demo.mjs incident "$sc" > /dev/null 2>&1
    id=$(tail -1 .culprit/demo/alerts.jsonl | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
    npx tsx packages/investigator/src/cli.ts > ".culprit/reliability-$sc-$i.log" 2>&1
    python3 - "$sc" "$i" "$id" ".culprit/reports/$id.json" >> "$OUT" <<'PY'
import json, sys, collections
sc, i, alert_id, path = sys.argv[1:]
truth = [json.loads(l) for l in open('.culprit/truth.jsonl') if l.strip()]
t = next((x for x in truth if x['alertId'] == alert_id), None)
try:
    r = json.load(open(path))
    if t is None: raise LookupError('no truth record for ' + alert_id)
except Exception as e:
    print(f"{sc}\t{i}\tERROR\t-\t-\t-\t-\t-\t-\t-\t{type(e).__name__}: {e}"); sys.exit()
expect = t['expect']
calls = r.get('llmCalls', [])
repro = sum(1 for c in calls if c['purpose'].startswith('write repro test'))
fix = sum(1 for c in calls if c['purpose'].startswith('write fix'))
models = collections.Counter(c['servedModel'] for c in calls)
o = r.get('outcome') or {}
if expect:
    # Correct only when the gate confirmed exactly the guilty SHA; an unproven matching suspect does not count.
    kind, correct = 'verdict', 'yes' if o.get('confirmedSha') == expect else 'NO'
else:
    # No commit is guilty: correct only when nothing is confirmed and no fix is offered.
    kind, correct = 'refusal', 'yes' if not o.get('confirmedSha') and not r.get('fix') and o.get('status') in ('inconclusive', 'correlated') else 'NO'
print("\t".join([sc, i, correct, kind, o.get('status', '-'), o.get('causeConfidence', '-'),
    'yes' if o.get('fixReadiness') == 'verified' else 'no', f"{r['durationMs']/1000:.1f}", str(repro), str(fix),
    ",".join(f"{m}x{n}" for m, n in models.items())]))
PY
    tail -1 "$OUT"
  done
done
python3 - "$OUT" <<'PY'
import csv, sys
rows = list(csv.DictReader(open(sys.argv[1]), delimiter='\t'))
for kind, label in (('verdict', 'correct verdicts'), ('refusal', 'correct refusals')):
    k = [r for r in rows if r['kind'] == kind]
    if k: print(f"{label}: {sum(r['correct'] == 'yes' for r in k)}/{len(k)}")
errors = [r for r in rows if r['correct'] == 'ERROR']
if errors: print(f"errors: {len(errors)}")
PY
