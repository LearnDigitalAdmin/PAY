/** `schoolFeeApi`: one HTTPS endpoint for the Shule Yangu fee flow (called by the WhatsApp bot with an HMAC signature). */
import { onRequest } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { SCHOOLFEE_API_KEY, verifyRequest } from "./auth";
import { paymentStatus, resolvePayer, startPayment, verifyReceipt } from "./service";

export const schoolFeeApi = onRequest(
  { region: "africa-south1", secrets: BUNDLE_SECRETS, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10, cors: false },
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
        default: res.status(400).json({ ok: false, code: "ACTION", message: "Unknown action." });
      }
    } catch (e) {
      console.error("schoolFeeApi error", e);
      res.status(500).json({ ok: false, code: "INTERNAL", message: "Something went wrong. Please try again." });
    }
  },
);
