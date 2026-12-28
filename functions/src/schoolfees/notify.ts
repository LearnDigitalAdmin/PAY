/**
 * Payment notifications for school fees. One notification record per settled payment (`feeNotifications/<reference>`, written by
 * settleFeePayment). Parents get the receipt as a short link by SMS; the school admin gets a plain alert.
 *
 * Cost (charged to the school's token wallet, the admin's `messageTokens`, in the same transaction that claims the notification):
 *   parent receipt / fee structure SMS  = 3 tokens per SMS segment (a longer SMS costs more)
 *   admin payment alert                 = 1 token per SMS segment
 * Not enough tokens: the notification waits (`held_tokens`) and the 10-minute job retries it; after 7 days it expires.
 * The payment itself is never affected by any of this.
 */
import { sendHpSms } from "../hpSms";
import { FEE_COL, feeDb } from "./db";
import { createDocLink, docUrl } from "./docs";
import { StructureData, classStructureOf, rosterClasses, structuresForClass } from "./structures";
import { WHATSAPP_SHORT, kes } from "./render";

export const RECEIPT_TOKEN_MULTIPLIER = 3;
const HELD_MAX_AGE_MS = 7 * 86_400_000;

/** SMS segments: 160 characters (153 when joined) in the GSM alphabet, 70 (67) when any other character is present. */
export function smsSegments(text: string): number {
  const gsm = /^[\x20-\x7e\n\r£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà€]*$/.test(text);
  const single = gsm ? 160 : 70, multi = gsm ? 153 : 67;
  return text.length <= single ? 1 : Math.ceil(text.length / multi);
}
export const tokensFor = (text: string, multiplier: number): number => smsSegments(text) * multiplier;

const e164ToHp = (p: string): string => p.replace(/^\+/, "");
const short = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const firstName = (s: string): string => s.trim().split(/\s+/)[0] ?? "";

/** Charges the wallet and returns true, or returns false when the balance is too low. Runs inside the caller's transaction. */
export type Tx = FirebaseFirestore.Transaction;

export async function processNotification(reference: string, now = Date.now()): Promise<"sent" | "held" | "skipped" | "failed"> {
  const db = feeDb();
  const nref = db.doc(`${FEE_COL.notifications}/${reference}`);
  const n0 = (await nref.get()).data() as { status?: string; receiptNo?: string; schoolId?: string; studentId?: string; to?: string; createdAt?: number; linkCode?: string; adminAlert?: boolean } | undefined;
  if (!n0 || (n0.status !== "queued" && n0.status !== "held_tokens")) return "skipped";
  if (n0.status === "held_tokens" && now - Number(n0.createdAt) > HELD_MAX_AGE_MS) { await nref.update({ status: "expired" }); return "skipped"; }

  const [rs, ss, sts] = await Promise.all([db.doc(`${FEE_COL.receipts}/${n0.receiptNo}`).get(), db.doc(`${FEE_COL.schools}/${n0.schoolId}`).get(), db.doc(`${FEE_COL.students}/${n0.studentId}`).get()]);
  const r = rs.data() as { amountMinor: number; balanceAfterMinor: number; studentName: string; receiptNo: string; linkCode?: string } | undefined;
  const school = ss.data() as { name?: string; adminUid?: string; adminPhone?: string; phone?: string } | undefined;
  const st = sts.data() as { parentPhone?: string; parentWhatsApp?: string; classCode?: string } | undefined;
  if (!r || !school?.adminUid) { await nref.update({ status: "failed", error: "missing_data" }); return "failed"; }

  let code = r.linkCode;
  if (!code) { code = await createDocLink({ kind: "receipt", schoolId: String(n0.schoolId), receiptNo: r.receiptNo }); await rs.ref.update({ linkCode: code }); }
  const sch = short(school.name ?? "School", 26);
  const parentMsg = `${sch}: KES ${(r.amountMinor / 100).toLocaleString("en-KE")} received for ${firstName(r.studentName)}. Balance ${kes(r.balanceAfterMinor)}. Receipt: ${docUrl(code)}${r.balanceAfterMinor > 0 ? ` Pay balance on WhatsApp: ${WHATSAPP_SHORT}` : ""}`;
  const adminMsg = `Fee received ${kes(r.amountMinor)}: ${short(r.studentName, 24)}${st?.classCode ? ` (${st.classCode})` : ""}. Receipt ${r.receiptNo}.`;
  const parents = [...new Set([n0.to, st?.parentPhone, st?.parentWhatsApp].map((p) => normalisePhone(p)).filter((p): p is string => !!p))];
  const adminTo = n0.adminAlert === false ? null : normalisePhone(school.adminPhone || school.phone); // false: a receipt re-send
  const cost = parents.length * tokensFor(parentMsg, RECEIPT_TOKEN_MULTIPLIER) + (adminTo ? tokensFor(adminMsg, 1) : 0);

  const claimed = await db.runTransaction(async (tx) => {
    const [ns, us] = await Promise.all([tx.get(nref), tx.get(db.doc(`users/${school.adminUid}`))]);
    const st0 = (ns.data() as { status?: string } | undefined)?.status;
    if (st0 !== "queued" && st0 !== "held_tokens") return "skip" as const;
    const bal = Number((us.data() as { messageTokens?: number } | undefined)?.messageTokens ?? 0);
    if (bal < cost) { tx.update(nref, { status: "held_tokens", needTokens: cost, linkCode: code }); return "held" as const; }
    tx.update(us.ref, { messageTokens: bal - cost });
    tx.update(nref, { status: "sending", tokensCharged: cost, linkCode: code, startedAt: now });
    return "go" as const;
  });
  if (claimed === "skip") return "skipped";
  if (claimed === "held") return "held";

  let refund = 0, okCount = 0;
  const send = async (to: string, msg: string, mult: number) => {
    const res = await sendHpSms({ mobile: e164ToHp(to), message: msg, track: { product: "schoolfee", ref: `${FEE_COL.notifications}/${reference}` } });
    if (res.success) okCount++; else refund += tokensFor(msg, mult);
  };
  for (const p of parents) await send(p, parentMsg, RECEIPT_TOKEN_MULTIPLIER);
  if (adminTo) await send(adminTo, adminMsg, 1);
  if (refund > 0) await db.runTransaction(async (tx) => {
    const ur = db.doc(`users/${school.adminUid}`); const u = await tx.get(ur);
    tx.update(ur, { messageTokens: Number((u.data() as { messageTokens?: number } | undefined)?.messageTokens ?? 0) + refund });
  });
  await nref.update({ status: okCount > 0 ? "sent" : "failed", sentAt: Date.now(), tokensCharged: cost - refund, recipients: parents.length + (adminTo ? 1 : 0), delivered: okCount });
  return okCount > 0 ? "sent" : "failed";
}

/** +2547XXXXXXXX from 07…, 7…, 2547…, +2547… (Kenyan mobile numbers only). */
export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const d = raw.replace(/[^\d]/g, "");
  const m = /^(?:254|0)?([17]\d{8})$/.exec(d);
  return m ? `+254${m[1]}` : null;
}

export async function processFeeNotifications(limit = 40, deadlineMs = Infinity): Promise<{ checked: number; sent: number; held: number }> {
  const snap = await feeDb().collection(FEE_COL.notifications).where("status", "in", ["queued", "held_tokens"]).limit(limit).get();
  let sent = 0, held = 0;
  for (const d of snap.docs) {
    if (Date.now() > deadlineMs) break;
    try { const r = await processNotification(d.id); if (r === "sent") sent++; else if (r === "held") held++; } catch (e) { console.error("feeNotification", d.id, (e as Error).message); }
  }
  return { checked: snap.size, sent, held };
}

// ───────────────────────────────────────────────────── fee structure SMS (admin asks the bot or the Register screen)
export async function sendStructureSms(i: { schoolId: string; classCode: string; termKey: string; requestedBy: string }, now = Date.now()):
  Promise<{ ok: true; recipients: number; tokens: number; link: string } | { ok: false; code: string; message: string }> {
  const db = feeDb();
  const cs = await classStructureOf(i.schoolId);
  const sdoc = (await structuresForClass(i.schoolId, i.classCode, cs)).find((d) => (d.data() as StructureData).termKey === i.termKey);
  if (!sdoc) return { ok: false, code: "NO_STRUCTURE", message: "Save the fee structure for that class and term first." };
  const s = sdoc.data() as StructureData;
  const classesServed = await rosterClasses(i.schoolId, i.classCode, i.termKey, cs);
  const school = (await db.doc(`${FEE_COL.schools}/${i.schoolId}`).get()).data() as { name?: string; adminUid?: string } | undefined;
  if (!school?.adminUid) return { ok: false, code: "NO_SCHOOL", message: "School not found." };
  const rosterDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (let k = 0; k < classesServed.length; k += 30) rosterDocs.push(...(await db.collection(FEE_COL.students).where("schoolId", "==", i.schoolId).where("classCode", "in", classesServed.slice(k, k + 30)).limit(2000).get()).docs);
  const roster = rosterDocs.map((d) => d.data() as { parentPhone?: string; parentWhatsApp?: string; archived?: boolean }).filter((x) => !x.archived);
  const phones = [...new Set(roster.flatMap((x) => [normalisePhone(x.parentPhone) ?? normalisePhone(x.parentWhatsApp)]).filter((p): p is string => !!p))];
  if (!phones.length) return { ok: false, code: "NO_RECIPIENTS", message: "No parent phone numbers found for that class." };
  const code = await createDocLink({ kind: "structure", schoolId: i.schoolId, termKey: i.termKey, classCode: i.classCode, items: s.items, dueAt: s.dueAt });
  const total = s.items.reduce((n, x) => n + x.amountMinor, 0);
  const msg = `${short(school.name ?? "School", 26)}: ${i.termKey.split("_")[1].replace("T", "Term ")} fees for ${i.classCode} are ${kes(total)}. Full structure: ${docUrl(code)} Pay via WhatsApp: ${WHATSAPP_SHORT}`;
  const cost = phones.length * tokensFor(msg, RECEIPT_TOKEN_MULTIPLIER);
  const gate = await db.runTransaction(async (tx) => {
    const ur = db.doc(`users/${school.adminUid}`); const u = await tx.get(ur);
    const bal = Number((u.data() as { messageTokens?: number } | undefined)?.messageTokens ?? 0);
    if (bal < cost) return { ok: false as const, bal };
    tx.update(ur, { messageTokens: bal - cost });
    return { ok: true as const, bal };
  });
  if (!gate.ok) return { ok: false, code: "TOKENS", message: `Not enough message tokens: this needs ${cost} tokens (${phones.length} parents × ${tokensFor(msg, RECEIPT_TOKEN_MULTIPLIER)}) and you have ${gate.bal}. Top up and try again.` };
  let refund = 0, delivered = 0;
  for (let k = 0; k < phones.length; k += 50) {
    const batch = phones.slice(k, k + 50);
    const res = await sendHpSms({ mobile: batch.map(e164ToHp).join(","), message: msg, track: { product: "schoolfee", ref: `feeSends/${i.schoolId}` } });
    if (res.success) delivered += batch.length; else refund += batch.length * tokensFor(msg, RECEIPT_TOKEN_MULTIPLIER);
  }
  if (refund > 0) await db.runTransaction(async (tx) => { const ur = db.doc(`users/${school.adminUid}`); const u = await tx.get(ur); tx.update(ur, { messageTokens: Number((u.data() as { messageTokens?: number } | undefined)?.messageTokens ?? 0) + refund }); });
  await db.collection("feeSends").doc(`${i.schoolId}_${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`).set({ schoolId: i.schoolId, kind: "structure", classCode: i.classCode, termKey: i.termKey, recipients: phones.length, delivered, tokens: cost - refund, by: i.requestedBy, createdAt: now });
  return { ok: true, recipients: delivered, tokens: cost - refund, link: docUrl(code) };
}
