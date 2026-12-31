/** `schoolFeeApi`: one HTTPS endpoint for the Shule Yangu fee flow (called by the WhatsApp bot with an HMAC signature). */
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { deskFeeAction } from "./desk";
import { SCHOOLFEE_API_KEY, verifyRequest } from "./auth";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { JOB_QUEUE } from "../scheduler/jobOptions";
import { checkSafaricomPhone } from "../phone/safaricom";
import { paymentStatus, resolvePayer, startForStudent, startPayment, verifyReceipt } from "./service";
import { botAction } from "./bot";
import { processFeeNotifications, processNotification, sendStructureSms } from "./notify";
import { FEE_COL, feeDb } from "./db";

export { schoolDocLink } from "./docs";

const BOT_ACTIONS = new Set(["botLogin", "botVerify", "botMe", "pChildren", "pBalance", "pReceipts", "pStructure", "pAttendance", "pPay", "pStatus", "pQuote", "aLookup", "aStructures", "tClasses", "tClassFees", "tAttendance", "aClasses", "aSummary", "aDefaulters", "aReceipts", "aPay", "aStructureSms"]);

export const schoolFeeApi = onRequest(
  { region: "africa-south1", secrets: BUNDLE_SECRETS, memory: "512MiB", timeoutSeconds: 90, maxInstances: 10, cors: false },
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.method !== "POST") { res.status(405).json({ ok: false, code: "METHOD", message: "POST only." }); return; }
    const raw = req.rawBody ? req.rawBody.toString("utf8") : "";
    const auth = verifyRequest(SCHOOLFEE_API_KEY.value(), req.get("x-sf-ts"), req.get("x-sf-sig"), raw);
    if (!auth.ok) { console.warn(`schoolFeeApi refused: ${auth.why}`); res.status(auth.status).json({ ok: false, code: "AUTH", message: "Not allowed." }); return; }
    try {
      const body = JSON.parse(raw) as { action?: string } & Record<string, unknown>;
      switch (body.action) {
        case "resolve": res.json(await resolvePayer(body)); return;
        case "pay": res.json(await startPayment(body)); return;
        case "status": res.json(await paymentStatus(body.reference)); return;
        case "verifyReceipt": res.json(await verifyReceipt(body)); return;
        // Called by the Register server after IT has proven the caller is the school's admin (same signed channel as the bot).
        case "adminPay": {
          const ph = checkSafaricomPhone(body.payPhone);
          if (!ph.ok) { res.json({ ok: false, code: "BAD_PHONE", message: ph.message }); return; }
          res.json(await startForStudent({ schoolId: String(body.schoolId ?? ""), studentId: String(body.studentId ?? ""), phone: ph.e164, amountMinor: body.amountMinor, by: "admin" }));
          return;
        }
        case "adminStructureSms": res.json(await sendStructureSms({ schoolId: String(body.schoolId ?? ""), classCode: String(body.classCode ?? ""), termKey: String(body.termKey ?? ""), requestedBy: String(body.requestedBy ?? "") })); return;
        // A queued receipt notification, sent now instead of at the next 10-minute job.
        case "adminNotify": {
          const id = String(body.notificationId ?? "");
          if (!/^[A-Za-z0-9_-]{8,120}$/.test(id) || (await feeDb().doc(`${FEE_COL.notifications}/${id}`).get()).get("schoolId") !== body.schoolId) { res.json({ ok: false, code: "NOT_FOUND" }); return; }
          const out = await processNotification(id);
          res.json({ ok: out === "sent", status: out });
          return;
        }
        default:
          if (BOT_ACTIONS.has(String(body.action))) { res.json(await botAction(String(body.action), body)); return; }
          res.status(400).json({ ok: false, code: "ACTION", message: "Unknown action." });
      }
    } catch (e) {
      console.error("schoolFeeApi error", e);
      res.status(500).json({ ok: false, code: "INTERNAL", message: "Something went wrong. Please try again." });
    }
  },
);

/** Retries receipt / alert SMS that were waiting for message tokens (or failed), every 10 minutes. Added to the single scheduler hub. */
export const jobSchoolFeeNotify = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 300, memory: "256MiB", secrets: BUNDLE_SECRETS },
  async () => { console.log("jobSchoolFeeNotify", await processFeeNotifications(40, Date.now() + 240_000)); });

/** Desk dashboard counter (DESK web app). Signed-in, approved desk agents only; see desk.ts. */
export const schoolFeeDesk = onCall(
  { region: "africa-south1", secrets: BUNDLE_SECRETS, memory: "512MiB", timeoutSeconds: 90, maxInstances: 10 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Please sign in.");
    try {
      return await deskFeeAction(req.auth.uid, (req.data ?? {}) as Record<string, unknown>);
    } catch (e) {
      console.error("schoolFeeDesk failed:", (e as Error)?.message);
      throw new HttpsError("internal", "Something went wrong. Please try again.");
    }
  },
);
