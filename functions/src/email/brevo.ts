// Transactional email through Brevo (https://developers.brevo.com/reference/sendtransacemail).
// Secrets (in the app-secrets-bundle JSON): BREVO_API_KEY (required), BREVO_SENDER_EMAIL (default noreply@mail.samuhia.co.ke), BREVO_SENDER_NAME.
// Free plan = 300 mails/day, so we stop at 270: notices stop at 240 so a Landlord Watch OTP can always still go out (OTPs may use the full 270).
// Never throws. Callers must bind `secrets: BUNDLE_SECRETS`.
import * as admin from "firebase-admin";
import axios from "axios";
import { bundleSecret } from "../secretsBundle";

const API_KEY = bundleSecret("BREVO_API_KEY"), SENDER_EMAIL = bundleSecret("BREVO_SENDER_EMAIL"), SENDER_NAME = bundleSecret("BREVO_SENDER_NAME");
export const DAILY_CAP = 270, NOTICE_CAP = 240;
export type MailKind = "otp" | "notice";
export interface MailAttachment { name: string; content: Buffer }
export interface MailInput { to: string; toName?: string; subject: string; text: string; html?: string; kind?: MailKind; attachments?: MailAttachment[]; tag?: string }

export const isEmail = (s: unknown): s is string => typeof s === "string" && /^[^\s@<>"]{1,64}@[^\s@<>"]{1,255}\.[a-z]{2,}$/i.test(s.trim()) && s.length <= 254;
export const maskEmail = (e: string): string => { const [u, d] = e.split("@"); return `${u.slice(0, 1)}${"*".repeat(Math.max(2, Math.min(5, u.length - 1)))}@${d}`; };
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const dayEat = (): string => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);

/** Plain, responsive HTML wrapper. Body lines are escaped; a line starting with "https://" becomes a button. */
export function emailHtml(title: string, lines: string[]): string {
  const body = lines.map((l) => (/^https:\/\/\S+$/.test(l) ? `<p><a href="${esc(l)}" style="background:#7A3E8E;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">Open</a></p>` : `<p style="margin:8px 0">${esc(l)}</p>`)).join("");
  return `<div style="font:15px/1.5 Arial,sans-serif;color:#1f2937;max-width:560px;margin:auto;padding:16px"><h2 style="color:#7A3E8E;margin:0 0 12px">${esc(title)}</h2>${body}<hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0 8px"><div style="font-size:12px;color:#6b7280">Powered by SAMUHIA &middot; samuhia.co.ke</div></div>`;
}

/** Reserve one slot in today's quota. false = cap reached. */
async function reserve(db: admin.firestore.Firestore, kind: MailKind): Promise<boolean> {
  const ref = db.doc(`emailQuota/${dayEat()}`), cap = kind === "otp" ? DAILY_CAP : NOTICE_CAP;
  return db.runTransaction(async (t) => { const n = Number((await t.get(ref)).data()?.count ?? 0); if (n >= cap) return false; t.set(ref, { count: n + 1, updatedAt: new Date().toISOString() }, { merge: true }); return true; });
}
const release = (db: admin.firestore.Firestore): Promise<unknown> => db.doc(`emailQuota/${dayEat()}`).set({ count: admin.firestore.FieldValue.increment(-1) }, { merge: true }).catch(() => undefined);

export async function sendEmail(db: admin.firestore.Firestore, m: MailInput): Promise<boolean> {
  try {
    const to = String(m.to ?? "").trim().toLowerCase(); if (!isEmail(to)) return false;
    const key = API_KEY.value(); if (!key) { console.error("sendEmail: BREVO_API_KEY missing from app-secrets-bundle"); return false; }
    const kind = m.kind ?? "notice"; if (!(await reserve(db, kind))) { console.error(`sendEmail: daily cap reached, dropped ${kind} "${m.subject}"`); return false; }
    try {
      const r = await axios.post("https://api.brevo.com/v3/smtp/email", {
        sender: { name: SENDER_NAME.value() || "Samuhia", email: SENDER_EMAIL.value() || "noreply@mail.samuhia.co.ke" },
        to: [{ email: to, ...(m.toName ? { name: m.toName.slice(0, 80) } : {}) }], subject: m.subject.slice(0, 200), textContent: m.text, htmlContent: m.html ?? emailHtml(m.subject, m.text.split("\n")),
        ...(m.attachments?.length ? { attachment: m.attachments.map((a) => ({ name: a.name, content: a.content.toString("base64") })) } : {}), ...(m.tag ? { tags: [m.tag.slice(0, 40)] } : {}),
      }, { headers: { "api-key": key, "content-type": "application/json", accept: "application/json" }, timeout: 20_000 });
      if (r.status >= 200 && r.status < 300) return true; await release(db); return false;
    } catch (e: any) { await release(db); console.error("sendEmail failed:", e?.response?.status, JSON.stringify(e?.response?.data ?? e?.message).slice(0, 200)); return false; }
  } catch (e: any) { console.error("sendEmail:", e?.message || e); return false; }
}
