// pmsTestEmail: sends three sample emails (agreement, rent received, Landlord Watch code) FROM Cloud Functions, so you see exactly what
// production sees: Brevo's answer for each (incl. IP-block errors) and the outbound IP Brevo gets. Protected by ADMIN_TEST_KEY (in the
// app-secrets-bundle). Use scripts/test-mail-from-functions.sh.
import { timingSafeEqual } from "crypto";
import axios from "axios";
import { onRequest } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { BUNDLE_SECRETS, bundleSecret } from "../secretsBundle";
import { emailHtml, isEmail, sendEmailDetailed } from "./brevo";

const KEY = bundleSecret("ADMIN_TEST_KEY");
const same = (a: string, b: string): boolean => a.length === b.length && a.length >= 16 && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const pmsTestEmail = onRequest({ region: REGION, memory: "256MiB", timeoutSeconds: 60, maxInstances: 2, cors: false, secrets: BUNDLE_SECRETS }, async (req, res) => {
  if (req.method !== "POST" || !same(String(req.headers["x-admin-key"] ?? ""), KEY.value())) { res.status(403).json({ error: "forbidden" }); return; }
  const db = plotDb();
  const to = String(req.body?.to ?? "").trim().toLowerCase(); if (!isEmail(to)) { res.status(400).json({ error: "send JSON {\"to\":\"you@example.com\"}" }); return; }
  let egressIp = "unknown"; try { egressIp = String((await axios.get("https://api.ipify.org", { timeout: 5000 })).data); } catch { /* ignore */ }
  const link = "https://pay.samuhia.co.ke/l/sample";
  const samples = [
    { kind: "agreement", subject: "Your management agreement - Mwangaza Apartments", html: emailHtml("Your management agreement is ready", ["Hi Jane,", "Samuhia has prepared the management agreement for Mwangaza Apartments. The PDF is attached to this email."], { preheader: "Your management agreement is attached", rows: [["Property", "Mwangaza Apartments"], ["Agreement ref", "LMA-12-261214"], ["Payment mode", "Direct pay"], ["Commission", "10% of rent collected"]], cta: { label: "View agreement", url: link } }), text: `Agreement ready: ${link}` },
    { kind: "rent", subject: "Rent received - KES 15,000", html: emailHtml("Rent received", ["Rent was paid for unit B12, Mwangaza Apartments."], { rows: [["Rent", "KES 15,000"], ["Commission", "KES 1,500"], ["Deductions", "KES 2,000 (gate repair)"], ["Your share", "KES 11,500"], ["Settlement", "0712***678, about 2 business days"]] }), text: "Rent KES 15,000 received for B12." },
    { kind: "otp", subject: "Your Landlord Watch verification code", html: emailHtml("Your verification code", ["Use this code to unlock your property details. It is valid for 5 minutes. Do not share it with anyone.", ], { rows: [["Code", "482 915"]] }), text: "Landlord Watch code 482915 (sample).", otp: true },
  ];
  const results: { kind: string; ok: boolean; status?: number; detail?: string }[] = [];
  for (const m of samples) { const r = await sendEmailDetailed(db, { to, subject: `[TEST] ${m.subject}`, text: m.text, html: m.html, kind: m.otp ? "otp" : "notice", tag: "test" }); results.push({ kind: m.kind, ok: r.ok, status: r.status, detail: r.message }); }
  res.json({ egressIp, note: "Cloud Functions IPs change, so Brevo IP blocking must stay off for production.", results });
});
