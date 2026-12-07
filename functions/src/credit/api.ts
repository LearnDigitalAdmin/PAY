// Transports for credit screening: Firebase callables (PMS landlord screen, PAY tenant UI) and one public HTTPS line for channels that
// cannot use the Firebase SDK (Desk web, WhatsApp, USSD gateways). The tenant line needs NO sign-in and NO Desk plan: the proof of
// identity is a one-time code sent to the phone the landlord holds for that ID.
import * as admin from "firebase-admin";
import { onCall, onRequest, HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { REGION } from "../mychama/config";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { toHttpsError } from "../landlordWatch/errors";
import { LW_BOT_API_KEY } from "../landlordWatch/api";
import { safeEqual } from "./reportCore";
import { SIGNED_IN_STARTS_PER_HOUR } from "./constants";
import * as svc from "./service";

const LIGHT = { region: REGION, secrets: BUNDLE_SECRETS, memory: "512MiB" as const, timeoutSeconds: 60, maxInstances: 20, cors: true };
type Req = CallableRequest<Record<string, any>>;
const ipOf = (req: Req): string | undefined => { const h = req.rawRequest?.headers?.["x-forwarded-for"]; return (typeof h === "string" ? h.split(",")[0].trim() : undefined) || req.rawRequest?.ip; };
const guard = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { throw toHttpsError(e); } };

// landlord / agent / office admin (signed in; role checked on the server)
export const creditLookup = onCall(LIGHT, (r: Req) => guard(() => svc.csLookup(svc.defaultDeps(), r.auth, r.data ?? {})));
export const creditStart = onCall(LIGHT, (r: Req) => guard(() => svc.csStart(svc.defaultDeps(), r.auth, r.data ?? {})));
export const creditPay = onCall(LIGHT, (r: Req) => guard(() => svc.csPay(svc.defaultDeps(), r.auth, r.data ?? {})));
export const creditStatus = onCall(LIGHT, (r: Req) => guard(() => svc.csStatus(svc.defaultDeps(), r.auth, r.data ?? {})));
export const creditList = onCall(LIGHT, (r: Req) => guard(() => svc.csList(svc.defaultDeps(), r.auth)));

// the tenant's own report (public line: no sign-in required)
export const creditTenantStart = onCall(LIGHT, (r: Req) => guard(() => svc.ctStart(svc.defaultDeps(), r.auth?.uid ? `uid:${r.auth.uid}` : ipOf(r), r.data ?? {}, r.auth?.uid ? SIGNED_IN_STARTS_PER_HOUR : undefined, true)));
export const creditTenantResendOtp = onCall(LIGHT, (r: Req) => guard(() => svc.ctResendOtp(svc.defaultDeps(), r.data ?? {})));
export const creditTenantVerify = onCall(LIGHT, (r: Req) => guard(() => svc.ctVerifyOtp(svc.defaultDeps(), r.data ?? {})));
export const creditTenantPay = onCall(LIGHT, (r: Req) => guard(() => svc.ctPay(svc.defaultDeps(), r.data ?? {})));
export const creditTenantStatus = onCall(LIGHT, (r: Req) => guard(() => svc.ctStatus(svc.defaultDeps(), r.data ?? {})));

/** Public JSON line for Desk and other channels: POST { action: start|resend|verify|pay|status, ...params }. Same rules and limits as the callables. */
export const creditPublic = onRequest({ ...LIGHT, invoker: "public" }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: { code: "method-not-allowed", message: "POST only." } }); return; }
  const d = svc.defaultDeps(), b = (req.body ?? {}) as Record<string, any>;
  // A trusted channel (the WhatsApp bot, same shared key as Landlord Watch) is rate-limited per end-user phone instead of per IP, because
  // every bot request leaves from the same few addresses. Without the key the caller is anonymous and limited by IP.
  const chanKey = String(req.get("x-lw-key") ?? "");
  const trusted = chanKey.length > 0 && safeEqual(chanKey, LW_BOT_API_KEY.value());
  const chanPhone = trusted && typeof b.channelPhone === "string" ? b.channelPhone.replace(/[^\d+]/g, "").slice(0, 16) : "";
  const ip = chanPhone ? `chan:${chanPhone}` : (typeof req.headers["x-forwarded-for"] === "string" ? String(req.headers["x-forwarded-for"]).split(",")[0].trim() : "") || req.ip;
  try {
    const out = b.action === "start" ? await svc.ctStart(d, ip, b, undefined, trusted)
      : b.action === "resend" ? await svc.ctResendOtp(d, b)
      : b.action === "verify" ? await svc.ctVerifyOtp(d, b)
      : b.action === "pay" ? await svc.ctPay(d, b)
      : b.action === "status" ? await svc.ctStatus(d, b)
      : (() => { throw new HttpsError("invalid-argument", "Unknown action."); })();
    res.status(200).json({ ok: true, data: out });
  } catch (e) {
    const h = toHttpsError(e);
    res.status(200).json({ ok: false, error: { code: h.code, message: h.message, details: h.details ?? null } });
  }
});

/** A paid order produces its report here even if the buyer closed the app: the status poll is only a second path to the same idempotent step. */
// Warm renders take ~150 ms, so one 2 GiB instance shares its Chromium across 4 reports at once; a spike scales out to 10 instances (40 at a time),
// and Eventarc redelivers events that hit the cap. `retryAt` lets a status poll re-run an order the generator missed.
export const creditOnOrderPaid = onDocumentWritten({ document: "creditOrders/{orderId}", region: "africa-south1", memory: "2GiB", timeoutSeconds: 120, maxInstances: 10, concurrency: 4, retry: false, secrets: BUNDLE_SECRETS }, async (event) => {
  const after = event.data?.after.data(), before = event.data?.before.data();
  if (!after || after.state !== "paid" || (before?.state === "paid" && before?.retryAt === after.retryAt)) return;
  await svc.generateForOrder(admin.firestore(), event.params.orderId, Date.now());
});
