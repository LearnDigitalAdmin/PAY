#!/usr/bin/env bash
# scheduler-ctl.sh - control the scheduler hub without a deploy. Works in Cloud Shell (needs gcloud, curl, jq).
#
#   bash scripts/scheduler-ctl.sh status                 every job: last action, last slot (Nairobi time), last error; and the switches
#   bash scripts/scheduler-ctl.sh pause                  stop everything (slots are skipped, NOT replayed on resume)
#   bash scripts/scheduler-ctl.sh resume
#   bash scripts/scheduler-ctl.sh disable <jobId> ...    skip these jobs
#   bash scripts/scheduler-ctl.sh enable  <jobId> ...
#   bash scripts/scheduler-ctl.sh run     <jobId> ...    run once on the next tick (within 5 minutes)
#   bash scripts/scheduler-ctl.sh jobs                   list the known job ids
#
# It edits the Firestore document schedulerConfig/hub (default database). Job ids are in functions/src/scheduler/registry.ts.
# PROJECT=<id> overrides the project (default plot-9fd6e).
set -u
PROJECT="${PROJECT:-plot-9fd6e}"
BASE="https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGISTRY="$HERE/../functions/src/scheduler/registry.ts"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
for t in gcloud curl jq; do command -v "$t" >/dev/null 2>&1 || die "'$t' is required"; done

known_jobs() { [ -f "$REGISTRY" ] && grep -o 'id: "job[A-Za-z0-9]*"' "$REGISTRY" | sed 's/id: "//; s/"//'; }
check_ids() {
  local known; known="$(known_jobs)"
  [ -n "$known" ] || return 0                      # registry not reachable from here: skip validation
  for id in "$@"; do printf '%s\n' "$known" | grep -Fxq "$id" || die "unknown job '$id' (see: bash scripts/scheduler-ctl.sh jobs)"; done
}
token() { gcloud auth print-access-token 2>/dev/null || die "gcloud is not logged in"; }

get() {   # $1 = document path; prints the JSON, or {} when it does not exist
  local out code
  out="$(curl -s -w '\n%{http_code}' -H "Authorization: Bearer $(token)" "$BASE/$1")"
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  case "$code" in 200) printf '%s' "$out" ;; 404) printf '{}' ;; *) die "Firestore read failed (HTTP $code): $out" ;; esac
}

read_config() {
  local c; c="$(get schedulerConfig/hub)"
  PAUSED="$(jq -r '.fields.paused.booleanValue // false' <<<"$c")"
  DISABLED="$(jq -c '[.fields.disabled.arrayValue.values[]?.stringValue]' <<<"$c")"
  RUNNOW="$(jq -c '[.fields.runNow.arrayValue.values[]?.stringValue]' <<<"$c")"
}

write_config() {
  local body code
  body="$(jq -n --argjson paused "$PAUSED" --argjson disabled "$DISABLED" --argjson runNow "$RUNNOW" '{fields:{
    paused:{booleanValue:$paused},
    disabled:{arrayValue:{values:($disabled|map({stringValue:.}))}},
    runNow:{arrayValue:{values:($runNow|map({stringValue:.}))}} }}')"
  code="$(curl -s -o /tmp/scheduler-ctl.out -w '%{http_code}' -X PATCH -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' \
    "$BASE/schedulerConfig/hub?updateMask.fieldPaths=paused&updateMask.fieldPaths=disabled&updateMask.fieldPaths=runNow" -d "$body")"
  [ "$code" = "200" ] || { cat /tmp/scheduler-ctl.out >&2; die "Firestore write failed (HTTP $code)"; }
}

cmd="${1:-status}"; shift || true
case "$cmd" in
  jobs)    known_jobs ;;
  status)
    read_config
    printf 'paused: %s | disabled: %s | run-now queue: %s\n\n' "$PAUSED" "$DISABLED" "$RUNNOW"
    out="$(curl -s -H "Authorization: Bearer $(token)" "$BASE/schedulerState?pageSize=100")"
    jq -r '(.documents // []) | sort_by(.name) | .[] | .fields as $f | [
        (.name | split("/") | last),
        ($f.lastAction.stringValue // "-"),
        (if $f.lastSlot.integerValue then (($f.lastSlot.integerValue | tonumber) / 1000 + 10800 | floor | strftime("%Y-%m-%d %H:%M")) else "-" end),
        ($f.lastError.stringValue // "")
      ] | @tsv' <<<"$out" | { printf 'JOB\tLAST ACTION\tLAST SLOT (Nairobi)\tLAST ERROR\n'; cat; } | { if command -v column >/dev/null 2>&1; then column -t -s $'\t'; else cat; fi; }
    ;;
  pause)   read_config; PAUSED=true;  write_config; echo "paused: no job will be queued (slots are skipped, not replayed)." ;;
  resume)  read_config; PAUSED=false; write_config; echo "resumed: jobs run again from their next slot." ;;
  disable) [ "$#" -ge 1 ] || die "usage: disable <jobId> ..."; check_ids "$@"; read_config
           DISABLED="$(jq -c --argjson add "$(printf '%s\n' "$@" | jq -R . | jq -sc .)" '. + $add | unique' <<<"$DISABLED")"; write_config; echo "disabled: $DISABLED" ;;
  enable)  [ "$#" -ge 1 ] || die "usage: enable <jobId> ..."; check_ids "$@"; read_config
           DISABLED="$(jq -c --argjson del "$(printf '%s\n' "$@" | jq -R . | jq -sc .)" '. - $del' <<<"$DISABLED")"; write_config; echo "disabled now: $DISABLED" ;;
  run)     [ "$#" -ge 1 ] || die "usage: run <jobId> ..."; check_ids "$@"; read_config
           RUNNOW="$(jq -c --argjson add "$(printf '%s\n' "$@" | jq -R . | jq -sc .)" '. + $add | unique' <<<"$RUNNOW")"; write_config
           echo "queued for the next tick (within 5 minutes): $RUNNOW" ;;
  *)       sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
