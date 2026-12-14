#!/usr/bin/env bash
# Sends one real test email through Brevo, using the same sender as the app. Usage:
#   bash scripts/test-mail.sh you@example.com            (reads BREVO_API_KEY from the app-secrets-bundle via gcloud)
#   BREVO_API_KEY=xkeysib-... bash scripts/test-mail.sh you@example.com
# Prints the HTTP status and Brevo's reply (messageId on success).
set -euo pipefail
TO="${1:?usage: test-mail.sh recipient@email}"
PROJECT="${PROJECT:-plot-9fd6e}"
BUNDLE_JSON="$(gcloud secrets versions access latest --secret=app-secrets-bundle --project="$PROJECT" 2>/dev/null || echo '{}')"
getk() { python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get(sys.argv[2],""))' "$BUNDLE_JSON" "$1"; }
KEY="${BREVO_API_KEY:-$(getk BREVO_API_KEY)}"; FROM="${BREVO_SENDER_EMAIL:-$(getk BREVO_SENDER_EMAIL)}"; NAME="${BREVO_SENDER_NAME:-$(getk BREVO_SENDER_NAME)}"
FROM="${FROM:-noreply@mail.samuhia.co.ke}"; NAME="${NAME:-Samuhia}"
[[ -n "$KEY" ]] || { echo "No BREVO_API_KEY (set it with scripts/add-secrets.sh or export it)."; exit 1; }
BODY="$(python3 -c 'import json,sys;print(json.dumps({"sender":{"name":sys.argv[2],"email":sys.argv[1]},"to":[{"email":sys.argv[3]}],"subject":"Samuhia test email","textContent":"If you can read this, Brevo sending works.","htmlContent":"<p>If you can read this, <b>Brevo sending works</b>.</p><p style=\"color:#6b7280;font-size:12px\">Powered by SAMUHIA</p>"}))' "$FROM" "$NAME" "$TO")"
curl -sS -w '\nHTTP %{http_code}\n' -X POST https://api.brevo.com/v3/smtp/email -H "api-key: $KEY" -H 'content-type: application/json' -H 'accept: application/json' -d "$BODY"
echo "Check the inbox (and spam) of $TO. Sender used: $NAME <$FROM>"
