#!/usr/bin/env bash
# Sends 3 formatted sample emails (agreement, rent, code) FROM the deployed Cloud Function and prints Brevo's answer + the outbound IP.
#   bash scripts/test-mail-from-functions.sh you@example.com
# Needs ADMIN_TEST_KEY in the app-secrets-bundle (add via scripts/add-secrets.sh) and `firebase deploy`/batch deploy of pmsTestEmail.
set -euo pipefail
TO="${1:?usage: test-mail-from-functions.sh recipient@email}"; PROJECT="${PROJECT:-plot-9fd6e}"; REGION="${REGION:-africa-south1}"
KEY="$(gcloud secrets versions access latest --secret=app-secrets-bundle --project="$PROJECT" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("ADMIN_TEST_KEY",""))')"
[[ -n "$KEY" ]] || { echo "ADMIN_TEST_KEY not in the bundle; set it with scripts/add-secrets.sh first."; exit 1; }
curl -sS -X POST "https://$REGION-$PROJECT.cloudfunctions.net/pmsTestEmail" -H "x-admin-key: $KEY" -H 'content-type: application/json' -d "{\"to\":\"$TO\"}"; echo
