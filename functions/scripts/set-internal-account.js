// Marks sales@samuhia.co.ke as the INTERNAL agency account: enterprise-level access, 100,000 SMS credits, unlimited offices/staff,
// Samuhia-branded agreements. Idempotent. Usage (from functions/, with Application Default Credentials for the project):
//   node scripts/set-internal-account.js [--email=sales@samuhia.co.ke] [--tokens=100000] [--dry-run]
const admin = require("firebase-admin");
const arg = (k, d) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || "").split("=")[1] || d;
const email = arg("email", "sales@samuhia.co.ke").toLowerCase(), tokens = Number(arg("tokens", "100000")), dry = process.argv.includes("--dry-run");
(async () => {
  admin.initializeApp(); const db = admin.firestore();
  let authUid = null; try { authUid = (await admin.auth().getUserByEmail(email)).uid; } catch { /* no auth user */ }
  let ref = authUid ? db.doc(`users/${authUid}`) : null; let snap = ref ? await ref.get() : null;
  if (!snap || !snap.exists) {
    for (const [f, v] of [["firebaseAuthUid", authUid], ["email", email]]) { if (!v) continue; const q = await db.collection("users").where(f, "==", v).limit(2).get(); if (q.size === 1) { snap = q.docs[0]; ref = snap.ref; break; } if (q.size > 1) throw new Error(`More than one users/ doc matches ${f}=${v}; refusing to guess.`); }
  }
  if (!snap || !snap.exists) throw new Error(`No users/ document for ${email}. Sign up once with that email first, then re-run.`);
  const patch = {
    internal: true, accountType: "agency", tier: "custom", customPlatformPct: 0.15, tokens,
    entitlements: { maxStaff: 1000, maxOffices: 1000, maxAgents: 1000, maxAccountants: 1000 },
    subscriptionExpiry: admin.firestore.Timestamp.fromDate(new Date("2099-12-31T00:00:00Z")), updatedAt: new Date().toISOString(),
  };
  console.log(`${dry ? "[dry-run] " : ""}users/${ref.id}`, JSON.stringify({ ...patch, subscriptionExpiry: "2099-12-31" }));
  if (!dry) await ref.set(patch, { merge: true });
  console.log("done. Existing tokens were:", snap.data().tokens ?? 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
