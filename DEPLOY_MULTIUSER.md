# PMS multi-user: server side (PAY + DESK + PMS `whatsapp` delegate)

Contract: `MULTIUSER_CONTRACT.md` v1.0.3 (master reconciled v1.0.1 to v1.0.3 into this patch: see the section at the end). Deploy order is contract section 13; do not reorder it.

What changed
- **PAY**: 14 new callables (`pmsFindExistingUser`, `pmsCreateMember`, `pmsUpdateMember`, `pmsSetMemberStatus`, `pmsAssignProperties`, `pmsMoveProperty`, `pmsConvertToAgency`, `pmsCreateOffice`, `pmsSetOfficePaystack`, `pmsLeaseIds`, `pmsInitCounters`, `pmsResolveConflict`, `pmsDecideMoveOut`, `pmsRefreshClaims`), 4 scheduler jobs, the payment gate, `resolveSettlementAccount`.
- **PAY fixes**: `setupAccount` now checks WHO may set payout details (before: any signed-in user could redirect any landlord's payouts); `agentSyncClaims` adds `pmsRole/officeId/scope/permVer` for owners and issues member claims; Paystack rent success goes through the fingerprint gate; `pmsAccountingBilling` resolves any member to the account root (owner and accountant only).
- **DESK**: no more direct writes into `users/{asset}/...` (Assets, PaymentsSuccess, AddInvc now call `desk_assetWrite`, which relays to the delegate); the bot's House-to-Rent SMS honours `Office.smsTokenPolicy`.
- **PMS `whatsapp`**: delegate `apiVersion: 2` (scope, stamping, counters, invoice gate, six new write actions); `supportAgents` are owner-only; `allocatePropertyOwnerId` accepts active team members.

## 1. PAY (step 1 of the contract order)
```bash
cd PAY
git apply --check pay-multiuser.patch && git apply pay-multiuser.patch
cd functions && npm ci && npm run build
for t in pms-fingerprint pms-identity pms-members pms-settlement pms-conflicts pms-jobs pms-fanout pms-billing scheduler-hub rent-settlement rent-flat-split desk-rentbatch lmm-flow; do node test/$t.check.js | tail -1; done
```
Expected passed: 13 / 9 / 17 / 13 / 15 / 15 / 15 / 6 / 24 / 12 / 8 / 9 / 28, plus `node test/pms-contract-103.check.js` (5). (`compliance-bot`, `compliance-service` and `desk-webhooks` fail the same way before this patch: unrelated.)

Deploy ONLY what changed (the other 90+ functions are not redeployed):
```bash
FUNCS="pmsFindExistingUser pmsCreateMember pmsUpdateMember pmsSetMemberStatus pmsAssignProperties pmsMoveProperty pmsConvertToAgency pmsCreateOffice pmsSetOfficePaystack pmsLeaseIds pmsInitCounters pmsResolveConflict pmsDecideMoveOut pmsRefreshClaims agentSyncClaims setupAccount processPayment desk_runRentBatch paystackCallback pmsAccountingBilling"
DRY_RUN=1 SKIP_BUILD=1 bash deploy-batches.sh $FUNCS        # preview
bash deploy-batches.sh $FUNCS
# the four scheduler jobs (hub registry entries; no legacy scheduler to delete):
bash deploy-batches.PAY.sh jobPmsConflictNag jobPmsSalaryAccrual jobPmsRollup jobPmsStaleInvites
```
`paystackCallback`/`processPayment`/`desk_runRentBatch` are included because rent success and rent charges now use the gate and `resolveSettlementAccount`. The hub picks the new jobs up on its next tick (first sight only records a baseline). They are NOT part of the 21-job cutover: `scripts/scheduler-cutover.sh` only reads registry lines that carry `legacy:`.

### 1a. Firestore index (needed by `jobPmsConflictNag`)
One collection-group field override. The index file lives in the PMS repo (AI1 owns `firestore.indexes.json`); until it ships there, create it once:
```json
{ "fieldOverrides": [ { "collectionGroup": "syncConflicts", "fieldPath": "status", "indexes": [ { "order": "ASCENDING", "queryScope": "COLLECTION_GROUP" } ] } ] }
```
Without it the nag job logs an `FAILED_PRECONDITION` with the console link and does nothing else (no data is touched).

### 1b. Counters migration (run once, safe to re-run)
```bash
cd PAY/functions && npm run build
GOOGLE_APPLICATION_CREDENTIALS=sa.json node scripts/pms-init-counters.js --dry-run
GOOGLE_APPLICATION_CREDENTIALS=sa.json node scripts/pms-init-counters.js
```
Sets `users/{root}/idCounters/{property,unit,tenant,invoice}` to `max(existing cloud id) + 1`, never below the old range starts (111 / 111001 / 11111 / 1111111), never lowers a counter that already moved. Owners also get it automatically (`pmsInitCounters`) when the new app first runs, so this is the sweep for accounts that have not opened the app yet.
**Do it before step 2**: the delegate refuses to create a property or an invoice on an account whose counter is behind its data (message "id counters are not initialised"); that is the safe failure, not a data problem.

## 2. DESK + PMS `whatsapp` delegate (step 2: stops Path B writes)
```bash
cd PMS && git apply --check pms-whatsapp-multiuser.patch && git apply pms-whatsapp-multiuser.patch
cd whatsapp && npm ci && npm run build
# delegate specs are *.spec.ts (node:test), compiled outside the deploy build:
npx tsc -p /path/to/tsconfig.spec.json && node --test <outDir>/desk/*.spec.js    # 72 pass; 1 pre-existing failure (send_sms_now ... idempotent) fails the same way before the patch
firebase deploy --only functions:deskdelegate,functions:allocatePropertyOwnerId,functions:addSupportAgent,functions:removeSupportAgent,functions:listSupportAgents --project plot-9fd6e   # names as in your codebase
```
```bash
cd DESK && git apply --check desk-multiuser.patch && git apply desk-multiuser.patch
node scripts/sync-desk-contract.mjs                          # regenerates src/desk/api/contract.ts (already included in the patch)
cd functions-desk && npm ci && npm test                      # 296 pass + new assets tests; 1 pre-existing failure ("public config is pushed...")
firebase deploy --only functions:desk_assetWrite             # codebase "desk"
cd ../functions && npm ci && npx tsc -p . && node --test lib/__tests__/house/*.test.js   # 36 pass; 2 pre-existing failures (tenant 3-units limit, refusals flow)
firebase deploy --only functions:<bot function that serves House-to-Rent>   # the one that runs sendInquiry
cd .. && npm ci && npm run build && firebase deploy --only hosting          # Plot Yangu screens now call desk_assetWrite
```
v1 delegate clients keep working until DESK deploys: `apiVersion` is optional, absent = v1 (no scope fields, no V2 actions).
**DESK must be live BEFORE step 3**: the new rules remove operator WRITE access under `managesAsset`; the old Plot Yangu screens would start failing.

## 3. PMS rules + indexes, 4. PMS app
Owned by AI1/AI2 (`plot-rules/**`, `firestore.indexes.json`, app). Rules ship with the app version that understands them. Nothing in this file touches them.

## Behaviour you should know
- **Desk scope**: without `officeId`/`propertyId` a desk acts on HEAD OFFICE properties only (on a single-user account that is all of them). `propertyId` alone resolves that property's own office; `officeId` alone is that office; both must agree.
- **Tenant ids** stay the tenant's National ID (the document id the app already uses). Property, unit-number-independent ids and invoice ids come from the shared counters. Unit ids stay `propertyId * 1000 + n`.
- **Reversal representation** (contract gap, decided here): reversing payment P sets `P.status='reversed'` and writes a record `{reversalOf: P.uid, status:'reversed', amount: P.amount, method:'reversal'}`. Totals count `status === 'applied'` only, so the net effect is exactly `-P.amount`. The invoice's `amountPaid` is adjusted in the same transaction (by what that payment actually credited, which is capped at the invoice total).
- **Paystack arriving after a colliding manual entry** is held (`paystack_vs_manual`, invoice not credited twice) until the conflict is resolved; the UI should pre-select the Paystack side.
- Members are created as a plain free `users/{nationalId}` doc marked `memberOf` + a member doc; they are never owners. Removing a member clears OUR claims only, revokes their tokens, ends their `staffPay` and unassigns them everywhere (resumable fan-out).
- Fan-outs (`pmsAssignProperties`, `pmsMoveProperty`) are resumable: call again with the same arguments to continue; `jobPmsConflictNag` also resumes any fan-out stalled for more than 10 minutes. Progress: `users/{root}/fanouts/{id}`.
- Settlement: office on its own Paystack (`paystackMode: 'own'` with an account) -> the office's subaccount, otherwise the root's. Closed offices and `own` without an account fall back to the root. LMM payouts stay account-level (see report: `lmm*` partial).

## Rollback
Everything is additive. To roll back: redeploy the previous PAY functions (the new callables simply disappear), leave `idCounters`, `offices`, `staffPay` etc. in place (nothing reads them in the old code). `setupAccount` rolling back re-opens the payout-redirection hole: do not do that without also restricting the callable at the IAM layer.

## Contract v1.0.1 to v1.0.3 reconciliation (applied by the master on top of AI3's work)
- `users/{root}.multiUser = true` is written in the same batch as the first member, in the office-creation transaction and by `pmsConvertToAgency`. The PMS security rules switch the payment gate, the invoice gate and "paid invoices are never deleted" on from that flag; without it the owner device bypasses the gate.
- `staffPay/{uid}.memberRole` is stamped on create/update (rules let an office admin read agents' pay only).
- Agent rollups carry `officeId` (rules let an office admin read their own agents' rollups).
- `paymentKeys/{fp}` (+ `ps_{reference}`) and `paymentNear/{nfp}` also carry `source`, `method`, `paymentDate`, so a client that loses a race can name the first contender without being allowed to read its payment.
- Members become `active` on their first `pmsRefreshClaims` / `agentSyncClaims`; the PMS rules require `active` plus a matching `permVer` on every request, so the app must call it right after sign-in.

