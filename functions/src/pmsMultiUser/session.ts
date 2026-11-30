// pmsRefreshClaims: any member (or the owner) re-reads their own doc and gets fresh claims. Clients call it when permVer mismatches.
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { ownerClaims, ownerPermVer, refreshMemberClaims, writeClaims } from "./claims";
import { resolveActor } from "./authz";

export const pmsRefreshClaims = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 20, cors: true },
  async (req): Promise<{ permVer: number }> => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Please sign in.");
    const db = plotDb();
    const m = await refreshMemberClaims(db, req.auth.uid);
    if (m) {
      if (m.member.status === "suspended" || m.member.status === "removed") throw new HttpsError("permission-denied", "forbidden-role", { reason: `member-${m.member.status}` });
      return { permVer: m.permVer };
    }
    const a = await resolveActor(db, req.auth);          // not a member: must be an owner
    if (a.role !== "owner") throw new HttpsError("permission-denied", "forbidden-role");
    const permVer = await ownerPermVer(db, a.rootId);
    await writeClaims(req.auth.uid, ownerClaims(a.rootId, permVer));
    return { permVer };
  });
