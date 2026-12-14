// Read-only. Usage (from functions/): node scripts/find-account.js
const admin = require("firebase-admin");
const { GoogleAuth } = require("google-auth-library");
const email = "sales@samuhia.co.ke";

(async () => {
  console.log("Project:", await new GoogleAuth().getProjectId());
  admin.initializeApp();
  const db = admin.firestore();

  let uid;
  try {
    uid = (await admin.auth().getUserByEmail(email)).uid;
    console.log("Auth uid:", uid);
  } catch (e) {
    console.log("Auth lookup failed:", e.code, e.message);
  }

  let found = 0;
  for (const col of await db.listCollections()) {
    if (uid && (await col.doc(uid).get()).exists) {
      console.log("Found by uid:", `${col.id}/${uid}`);
      found++;
    }
    const q = await col.where("email", "==", email).limit(3).get();
    q.forEach((d) => { console.log("Found by email:", d.ref.path); found++; });
  }
  console.log("Matches:", found);
})().catch((e) => { console.error(e.message); process.exit(1); });
