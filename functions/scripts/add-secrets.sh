#!/usr/bin/env bash
# Adds/updates keys in the JSON secret "app-secrets-bundle" (merge: existing keys are kept, same-name keys are overwritten).
# 1) Edit the KEY=VALUE lines below (leave a value empty to skip it).  2) Run:  bash scripts/add-secrets.sh [--dry-run]
# Needs: gcloud (logged in, with Secret Manager access) and python3. Functions pick up the new version on their next deploy/cold start;
# to apply immediately redeploy: firebase deploy --only functions:pmsLandlord,functions:paystackCallback,functions:lwApi
set -euo pipefail
PROJECT="${PROJECT:-plot-9fd6e}"
SECRET="app-secrets-bundle"

# ======== EDIT HERE ========
declare -A NEW=(
  [BREVO_API_KEY]=""                              # Brevo > SMTP & API > API keys (starts with xkeysib-)
  [BREVO_SENDER_EMAIL]="" # must be on your authenticated domain
  [BREVO_SENDER_NAME]=""
  [ADMIN_TEST_KEY]="a0006329-454b-4692-8960-62f23b467893"
  # [ANOTHER_KEY]="value"
)
# ===========================

CUR="$(gcloud secrets versions access latest --secret="$SECRET" --project="$PROJECT" 2>/dev/null || echo '{}')"
export CUR; for k in "${!NEW[@]}"; do export "NEW_$k=${NEW[$k]}"; done
MERGED="$(python3 - <<'PY'
import json, os
cur = json.loads(os.environ.get("CUR") or "{}")
added = []
for k, v in os.environ.items():
    if k.startswith("NEW_") and v.strip():
        cur[k[4:]] = v.strip(); added.append(k[4:])
print(json.dumps(cur, separators=(",", ":")))
import sys; print("keys set: " + ", ".join(sorted(added)) if added else "nothing to add", file=sys.stderr)
PY
)"
if [[ "${1:-}" == "--dry-run" ]]; then echo "dry-run: bundle now has $(python3 -c 'import json,sys;print(len(json.loads(sys.argv[1])))' "$MERGED") keys, nothing written."; exit 0; fi
printf '%s' "$MERGED" | gcloud secrets versions add "$SECRET" --project="$PROJECT" --data-file=- >/dev/null
echo "Wrote a new version of $SECRET. Redeploy the functions that use it (or wait for a cold start)."
