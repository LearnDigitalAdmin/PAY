#!/usr/bin/env bash
# scheduler-cutover.sh - move from 21 Cloud Scheduler jobs to the single schedulerHub job. Run from Cloud Shell
# (needs gcloud). Every step is idempotent and prints what it did. The old/new name pairs are read from
# functions/src/scheduler/registry.ts, so this script cannot drift from the code.
#
#   bash scripts/scheduler-cutover.sh plan          print the whole sequence (changes nothing)
#   bash scripts/scheduler-cutover.sh iam           one-time permissions so the hub can queue tasks and tasks can run
#   bash scripts/scheduler-cutover.sh check         are the 21 new job functions deployed?
#   bash scripts/scheduler-cutover.sh delete-old    delete the 21 retired functions AND their Cloud Scheduler jobs
#   bash scripts/scheduler-cutover.sh verify        after deploying schedulerHub: one Scheduler job, 21 queues, nothing old left
#
# Options: PROJECT=<id> (default plot-9fd6e), --yes (no confirmation), --skip-check (delete even if new functions are missing: don't).
set -u
PROJECT="${PROJECT:-plot-9fd6e}"
REGION="us-central1"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGISTRY="$HERE/../functions/src/scheduler/registry.ts"
YES=0; SKIP_CHECK=0
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
command -v gcloud >/dev/null 2>&1 || die "gcloud is required (use Cloud Shell)"
[ -f "$REGISTRY" ] || die "run this from the PAY repo (cannot find $REGISTRY)"

cmd="${1:-plan}"; [ "$#" -gt 0 ] && shift
for a in "$@"; do case "$a" in --yes|-y) YES=1 ;; --skip-check) SKIP_CHECK=1 ;; *) die "unknown option $a" ;; esac; done

# "newId legacyName" pairs, from the registry
pairs() { grep -oE 'id: "job[A-Za-z0-9]+", legacy: "[A-Za-z0-9_]+"' "$REGISTRY" | sed -E 's/id: "([^"]+)", legacy: "([^"]+)"/\1 \2/'; }
NPAIRS="$(pairs | wc -l | tr -d ' ')"
[ "$NPAIRS" -eq 21 ] || die "expected 21 jobs in the registry, found $NPAIRS"

functions_here() { gcloud functions list --v2 --regions="$REGION" --project "$PROJECT" --format='value(name.basename())' 2>/dev/null; }
jobs_here()      { gcloud scheduler jobs list --location="$REGION" --project "$PROJECT" --format='value(name.basename())' 2>/dev/null; }
has() { printf '%s\n' "$1" | grep -Fxq -- "$2"; }

case "$cmd" in
plan)
  cat <<EOF
Cutover order (project $PROJECT, region $REGION). Do it between 10:30 and 22:30 Nairobi time: no daily job has a slot then.

  0. Apply the three patches (PAY, PMS, DESK), build, run the tests.
  1. bash scripts/scheduler-cutover.sh iam               (once)
  2. Deploy the 21 NEW job functions (not schedulerHub yet), repo by repo. The old functions keep running meanwhile.
       PAY : bash deploy-batches.PAY.sh $(pairs | awk '{print $1}' | head -10 | tr '\n' ' ')
       PMS : bash deploy-batches.PMS.sh $(pairs | awk '{print $1}' | sed -n 11,14p | tr '\n' ' ')
       DESK: bash deploy-batches.DESK.sh $(pairs | awk '{print $1}' | sed -n 15,21p | tr '\n' ' ')
  3. bash scripts/scheduler-cutover.sh check             (must say all 21 are deployed)
  4. bash scripts/scheduler-cutover.sh delete-old        (deletes the 21 old functions and their Cloud Scheduler jobs)
  5. PAY : bash deploy-batches.PAY.sh schedulerHub       (creates the ONE Cloud Scheduler job; first tick only records a baseline)
  6. bash scripts/scheduler-cutover.sh verify
  7. Smoke test: bash scripts/scheduler-ctl.sh run jobDeskReconcileTickets   then   bash scripts/scheduler-ctl.sh status
EOF
  ;;

iam)
  PN="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')" || die "cannot read the project"
  SA="$(gcloud run services describe schedulerhub --region "$REGION" --project "$PROJECT" --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null)"
  [ -n "$SA" ] || SA="${PN}-compute@developer.gserviceaccount.com"
  say "Hub runtime service account: $SA"
  say "Granting: Cloud Tasks enqueuer (queue the jobs), Cloud Run invoker (Cloud Tasks calls the job functions as this account),"
  say "          and permission to act as itself (Cloud Tasks signs the call with it)."
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="roles/cloudtasks.enqueuer" --condition=None --quiet >/dev/null || die "enqueuer grant failed"
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="roles/run.invoker" --condition=None --quiet >/dev/null || die "invoker grant failed"
  gcloud iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$SA" --role="roles/iam.serviceAccountUser" --project "$PROJECT" --quiet >/dev/null || die "actAs grant failed"
  say "Done. (Safe to re-run. If you later give the hub its own service account, run this again.)"
  ;;

check)
  have="$(functions_here)"; [ -n "$have" ] || die "could not list functions (gcloud auth / project?)"
  missing=0
  while read -r id legacy; do
    if has "$have" "$id"; then say "  ok       $id"; else say "  MISSING  $id   (deploy it before deleting $legacy)"; missing=$((missing + 1)); fi
  done < <(pairs)
  [ "$missing" -eq 0 ] && say "All 21 new job functions are deployed." || { say "$missing missing."; exit 1; }
  ;;

delete-old)
  have="$(functions_here)"; [ -n "$have" ] || die "could not list functions (gcloud auth / project?)"
  if [ "$SKIP_CHECK" -ne 1 ]; then
    miss=""; while read -r id legacy; do has "$have" "$id" || miss="$miss $id"; done < <(pairs)
    [ -z "$miss" ] || die "refusing to delete: these new job functions are not deployed yet:$miss"
  fi
  jobs="$(jobs_here)"
  say "Will delete (function + its Cloud Scheduler job) in $PROJECT / $REGION:"
  n=0; while read -r id legacy; do
    f="no function"; j="no job"; has "$have" "$legacy" && f="function"; has "$jobs" "firebase-schedule-$legacy-$REGION" && j="scheduler job"
    printf '  %-30s %s + %s\n' "$legacy" "$f" "$j"; n=$((n + 1))
  done < <(pairs)
  if [ "$YES" -ne 1 ]; then
    printf '\nType DELETE to continue: '; read -r ans; [ "$ans" = "DELETE" ] || { say "Cancelled."; exit 1; }
  fi
  failed=0
  while read -r id legacy; do
    job="firebase-schedule-$legacy-$REGION"
    if has "$jobs" "$job"; then
      gcloud scheduler jobs delete "$job" --location="$REGION" --project "$PROJECT" --quiet >/dev/null 2>&1 && say "  deleted job       $job" || { say "  FAILED job        $job"; failed=$((failed + 1)); }
    else say "  (no job)          $job"; fi
    if has "$have" "$legacy"; then
      gcloud functions delete "$legacy" --gen2 --region="$REGION" --project "$PROJECT" --quiet >/dev/null 2>&1 && say "  deleted function  $legacy" || { say "  FAILED function   $legacy"; failed=$((failed + 1)); }
    else say "  (no function)     $legacy"; fi
  done < <(pairs)
  if [ "$failed" -eq 0 ]; then say "Old jobs and functions are gone. Next: deploy schedulerHub (step 5 of 'plan')."; else say "$failed step(s) failed: re-run (it skips what is already deleted)."; exit 1; fi
  ;;

verify)
  bad=0
  jobs="$(jobs_here)"
  if has "$jobs" "firebase-schedule-schedulerHub-$REGION"; then say "  PASS  the hub job exists: firebase-schedule-schedulerHub-$REGION"
  else say "  FAIL  the hub job firebase-schedule-schedulerHub-$REGION does not exist (deploy schedulerHub)"; bad=$((bad + 1)); fi
  oldjobs=""; others=""
  while IFS= read -r j; do
    [ -z "$j" ] && continue; [ "$j" = "firebase-schedule-schedulerHub-$REGION" ] && continue
    if pairs | awk -v j="$j" -v r="$REGION" '{ if (j == "firebase-schedule-" $2 "-" r) f = 1 } END { exit !f }'; then oldjobs="$oldjobs $j"; else others="$others $j"; fi
  done <<<"$jobs"
  [ -z "$oldjobs" ] && say "  PASS  no retired Cloud Scheduler job is left" || { say "  FAIL  retired jobs still exist:$oldjobs"; bad=$((bad + 1)); }
  [ -z "$others" ] || say "  INFO  other Cloud Scheduler jobs in $REGION (not part of this cutover):$others"
  have="$(functions_here)"; left=""; newmiss=""
  while read -r id legacy; do has "$have" "$legacy" && left="$left $legacy"; has "$have" "$id" || newmiss="$newmiss $id"; done < <(pairs)
  [ -z "$left" ] && say "  PASS  no retired scheduled function is left" || { say "  FAIL  retired functions still deployed:$left"; bad=$((bad + 1)); }
  [ -z "$newmiss" ] && say "  PASS  all 21 job functions are deployed" || { say "  FAIL  job functions missing:$newmiss"; bad=$((bad + 1)); }
  queues="$(gcloud tasks queues list --location="$REGION" --project "$PROJECT" --format='value(name.basename())' 2>/dev/null)"; qmiss=""
  while read -r id legacy; do has "$queues" "$id" || qmiss="$qmiss $id"; done < <(pairs)
  [ -z "$qmiss" ] && say "  PASS  all 21 Cloud Tasks queues exist" || { say "  FAIL  queues missing:$qmiss"; bad=$((bad + 1)); }
  if [ "$bad" -eq 0 ]; then say "Verified. Smoke test: bash scripts/scheduler-ctl.sh run jobDeskReconcileTickets; wait 5 minutes; bash scripts/scheduler-ctl.sh status"
  else say "$bad check(s) failed."; exit 1; fi
  ;;
*) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
