#!/usr/bin/env bash
# One-time: adds SCHOOLFEE_API_KEY (the password the WhatsApp bot signs its requests with) to PAY's secret bundle.
# Existing keys in the bundle are kept untouched. Run from the PAY repo root in Git Bash:  bash scripts/add-schoolfee-key.sh
# It prints the new key ONCE at the end: keep it, the DESK bot needs the same value in the next phase.
set -euo pipefail
PROJECT="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(".firebaserc","utf8")).projects.default)')"
CUR="$(firebase functions:secrets:access app-secrets-bundle --project "$PROJECT")"
[ -n "$CUR" ] || { echo "Could not read app-secrets-bundle. Run 'firebase login' and try again."; exit 1; }
NEWKEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
node -e 'const b=JSON.parse(process.argv[1]); if(b.SCHOOLFEE_API_KEY){console.error("SCHOOLFEE_API_KEY already exists. Nothing changed.");process.exit(3)} b.SCHOOLFEE_API_KEY=process.argv[2]; process.stdout.write(JSON.stringify(b))' "$CUR" "$NEWKEY" \
  | firebase functions:secrets:set app-secrets-bundle --data-file - --project "$PROJECT"
echo; echo "SCHOOLFEE_API_KEY = $NEWKEY"
