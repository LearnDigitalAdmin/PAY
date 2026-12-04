// pmsDeskAdmin: Desk's way to onboard offices and staff for a landlord. The PMS desk delegate (which already checked the agent is
// authorised by the landlord) calls this with the shared key; the work is the SAME code the owner's own screens run (createOfficeCore /
// createMemberCore): same role rules, same plan limits (assertRoomFor), same atomic transaction, same invite, same audit trail.
import { HttpsError, onRequest } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { safeEqual } from "../landlordWatch/keys";
import { CR_SERVER_KEY } from "../compliance/api";
import type { Actor } from "./authz";
import { createMemberCore } from "./members";
import { createOfficeCore } from "./offices";
import { HO_OFFICE_ID } from "./types";

const ACTIONS = ["create_office", "create_member"] as const;
const ROOT = /^[A-Za-z0-9_-]{6,128}$/;

export const pmsDeskAdmin = onRequest({ region: REGION, cors: false, memory: "512MiB", timeoutSeconds: 120, maxInstances: 3, secrets: BUNDLE_SECRETS }, async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: { code: "invalid-argument", message: "POST only." } }); return; }
  const key = String(req.get("x-cr-key") ?? "");
  if (!key || !safeEqual(key, CR_SERVER_KEY.value())) { res.status(401).json({ ok: false, error: { code: "unauthenticated", message: "Unauthorized." } }); return; }
  try {
    const b = (req.body ?? {}) as { action?: string; rootId?: string; agentCode?: string; data?: unknown };
    if (!ACTIONS.includes(b.action as (typeof ACTIONS)[number])) throw new HttpsError("invalid-argument", "Unknown action.");
    const rootId = String(b.rootId ?? "");
    if (!ROOT.test(rootId)) throw new HttpsError("invalid-argument", "Missing landlord.");
    const db = plotDb();
    const snap = await db.doc(`users/${rootId}`).get();
    const root = snap.data();
    if (!snap.exists || !root || root.memberOf || root.creationType === "member") throw new HttpsError("not-found", "Landlord account not found.");
    // The landlord's authority, exercised by a named desk agent: audit entries carry "desk:AGT-..." as the actor uid.
    const a: Actor = { uid: `desk:${String(b.agentCode ?? "unknown").slice(0, 20)}`, rootId, role: "owner", officeId: HO_OFFICE_ID, scope: "account", member: null, root };
    const data = b.action === "create_office" ? await createOfficeCore(db, a, b.data) : await createMemberCore(db, a, b.data);
    res.status(200).json({ ok: true, data });
  } catch (e) {
    const code = e instanceof HttpsError ? e.code : "internal";
    const message = e instanceof HttpsError ? (e.message === "forbidden-role" ? String((e.details as { reason?: string } | undefined)?.reason ?? e.message) : e.message) : "Something went wrong.";
    if (!(e instanceof HttpsError)) console.error("pmsDeskAdmin:", e);
    res.status(200).json({ ok: false, error: { code, message } });
  }
});
