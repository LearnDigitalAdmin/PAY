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

export interface EmailOpts { rows?: [string, string][]; cta?: { label: string; url: string }; preheader?: string }
/** Official-looking, responsive (table-based, inline CSS so Gmail/Outlook keep it). Lines are escaped; a bare https:// line becomes a button. */
export function emailHtml(title: string, lines: string[], o: EmailOpts = {}): string {
  const btn = (label: string, url: string): string => `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:16px 0"><tr><td style="background:#7A3E8E;border-radius:8px"><a href="${esc(url)}" style="display:inline-block;padding:12px 22px;font:600 14px Arial,sans-serif;color:#ffffff;text-decoration:none">${esc(label)}</a></td></tr></table>`;
  const paras = lines.filter((l) => l.trim()).map((l) => (/^https:\/\/\S+$/.test(l.trim()) ? btn(o.cta?.label ?? "Open", l.trim()) : `<p style="margin:0 0 12px;font:15px/1.55 Arial,sans-serif;color:#1f2937">${esc(l)}</p>`)).join("");
  const rows = o.rows?.length ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 16px;border:1px solid #e5e7eb;border-radius:8px;border-collapse:separate">${o.rows.map(([k, v], i) => `<tr><td style="padding:9px 12px;font:13px Arial,sans-serif;color:#6b7280;width:38%;${i ? "border-top:1px solid #f1f5f9" : ""}">${esc(k)}</td><td style="padding:9px 12px;font:600 14px Arial,sans-serif;color:#111827;${i ? "border-top:1px solid #f1f5f9" : ""}">${esc(v)}</td></tr>`).join("")}</table>` : "";
  const cta = o.cta && !lines.some((l) => l.trim() === o.cta!.url) ? btn(o.cta.label, o.cta.url) : "";
  return `<!doctype html><html><body style="margin:0;background:#f3f4f6"><span style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(o.preheader ?? title)}</span>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#7A3E8E;padding:18px 24px"><span style="font:700 20px Arial,sans-serif;letter-spacing:3px;color:#ffffff">SAMUHIA</span></td></tr>
<tr><td style="padding:26px 24px 8px"><h1 style="margin:0 0 14px;font:700 20px Arial,sans-serif;color:#111827">${esc(title)}</h1>${paras}${rows}${cta}</td></tr>
<tr><td style="padding:14px 24px 22px;border-top:1px solid #e5e7eb;font:12px/1.5 Arial,sans-serif;color:#6b7280">Powered by Plot Yangu, a Samuhia product &middot; <a href="https://samuhia.co.ke" style="color:#6b7280">samuhia.co.ke</a><br>This is an automated message. Please do not reply to it.</td></tr>
</table></td></tr></table></body></html>`;
}

/** Reserve one slot in today's quota. false = cap reached. */
async function reserve(db: admin.firestore.Firestore, kind: MailKind): Promise<boolean> {
  const ref = db.doc(`emailQuota/${dayEat()}`), cap = kind === "otp" ? DAILY_CAP : NOTICE_CAP;
  return db.runTransaction(async (t) => { const n = Number((await t.get(ref)).data()?.count ?? 0); if (n >= cap) return false; t.set(ref, { count: n + 1, updatedAt: new Date().toISOString() }, { merge: true }); return true; });
}
const release = (db: admin.firestore.Firestore): Promise<unknown> => db.doc(`emailQuota/${dayEat()}`).set({ count: admin.firestore.FieldValue.increment(-1) }, { merge: true }).catch(() => undefined);

export interface MailResult { ok: boolean; status?: number; message?: string }
export async function sendEmail(db: admin.firestore.Firestore, m: MailInput): Promise<boolean> { return (await sendEmailDetailed(db, m)).ok; }
/** Same as sendEmail but says WHY it failed (used by the test function). */
export async function sendEmailDetailed(db: admin.firestore.Firestore, m: MailInput): Promise<MailResult> {
  try {
    const to = String(m.to ?? "").trim().toLowerCase(); if (!isEmail(to)) return { ok: false, message: "invalid recipient" };
    const key = API_KEY.value(); if (!key) { console.error("sendEmail: BREVO_API_KEY missing from app-secrets-bundle"); return { ok: false, message: "BREVO_API_KEY missing from app-secrets-bundle (or the function does not bind it / has not been redeployed)" }; }
    const kind = m.kind ?? "notice"; if (!(await reserve(db, kind))) { console.error(`sendEmail: daily cap reached, dropped ${kind} "${m.subject}"`); return { ok: false, message: "daily cap reached" }; }
    try {
      const r = await axios.post("https://api.brevo.com/v3/smtp/email", {
        sender: { name: SENDER_NAME.value() || "Samuhia", email: SENDER_EMAIL.value() || "noreply@mail.samuhia.co.ke" },
        to: [{ email: to, ...(m.toName ? { name: m.toName.slice(0, 80) } : {}) }], subject: m.subject.slice(0, 200), textContent: m.text, htmlContent: m.html ?? emailHtml(m.subject, m.text.split("\n")),
        ...(m.attachments?.length ? { attachment: m.attachments.map((a) => ({ name: a.name, content: a.content.toString("base64") })) } : {}), ...(m.tag ? { tags: [m.tag.slice(0, 40)] } : {}),
      }, { headers: { "api-key": key, "content-type": "application/json", accept: "application/json" }, timeout: 20_000 });
      if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status, message: String(r.data?.messageId ?? "") }; await release(db); return { ok: false, status: r.status };
    } catch (e: any) { await release(db); const msg = JSON.stringify(e?.response?.data ?? e?.message).slice(0, 300); console.error("sendEmail failed:", e?.response?.status, msg); return { ok: false, status: e?.response?.status, message: msg }; }
  } catch (e: any) { console.error("sendEmail:", e?.message || e); return { ok: false, message: String(e?.message || e) }; }
}
