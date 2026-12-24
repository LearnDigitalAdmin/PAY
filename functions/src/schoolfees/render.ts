/**
 * Branded school documents (receipt, fee structure, receipt check page) as print-ready HTML. Pure functions: everything that
 * goes into the page is escaped, colours and logos are validated, so a school can never inject markup into a document.
 * Header: the school's own logo when it uploaded one, otherwise a header designed from its name, details and colour.
 * Footer: Shule Yangu first, then the other Samuhia products (same footer idea as PMS receipts).
 */
import { BRAND_LOGOS } from "../credit/brandAssets";
import { SHULE_YANGU_LOGO_PNG } from "./brandShule";

export interface Brand { schoolName: string; tagline?: string; address?: string; phone?: string; email?: string; accent: string; logo?: string; footerNote?: string }
export const DEFAULT_ACCENT = "#00a07a";
/** The Samuhia WhatsApp bot parents pay through. */
export const WHATSAPP_NUMBER = "254101716473";
export const WHATSAPP_LINK = `https://wa.me/${WHATSAPP_NUMBER}`;
export const WHATSAPP_SHORT = `wa.me/${WHATSAPP_NUMBER}`;
const MAX_LOGO_BYTES = 500 * 1024;

export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
export const okColour = (c: unknown): c is string => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);
export const okLogo = (u: unknown): u is string => typeof u === "string" && u.length < MAX_LOGO_BYTES * 1.4 + 64 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(u);
const clip = (v: unknown, n: number): string => String(v ?? "").trim().slice(0, n);

export function makeBrand(schoolName: string, raw: Record<string, unknown> | undefined, logo?: string): Brand {
  const r = raw ?? {};
  return {
    schoolName: clip(r.displayName, 80) || schoolName, tagline: clip(r.tagline, 100) || undefined, address: clip(r.address, 120) || undefined,
    phone: clip(r.phone, 30) || undefined, email: clip(r.email, 80) || undefined, footerNote: clip(r.footerNote, 160) || undefined,
    accent: okColour(r.accent) ? r.accent : DEFAULT_ACCENT, logo: okLogo(logo) ? logo : undefined,
  };
}

export const kes = (minor: number): string => `KES ${(minor / 100).toLocaleString("en-KE", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const date = (ms: number): string => new Date(ms).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Nairobi" });
const time = (ms: number): string => new Date(ms).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Nairobi" });
const initials = (n: string): string => n.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w) && !/^(the|of|and)$/i.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "S";
const png = (b64: string, h: number): string => `<img alt="" style="height:${h}px;vertical-align:middle" src="data:image/png;base64,${b64}"/>`;

const CSS = (a: string) => `*{box-sizing:border-box}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#1f2933;font-size:12px;line-height:1.45}
.pg{max-width:760px;margin:0 auto;padding:6px 4px}.hd{display:flex;align-items:center;gap:14px;padding-bottom:12px;border-bottom:3px solid ${a}}
.hd img.lg{max-height:64px;max-width:200px;object-fit:contain}.mono{width:56px;height:56px;border-radius:50%;background:${a};color:#fff;font-weight:700;font-size:22px;display:flex;align-items:center;justify-content:center;flex:none}
.hd h1{margin:0;font-size:20px;color:#0d1117}.hd p{margin:1px 0 0;color:#5a6a74;font-size:11px}
.ttl{display:flex;justify-content:space-between;align-items:flex-end;margin:16px 0 10px}.ttl h2{margin:0;font-size:17px;letter-spacing:1px;color:${a};text-transform:uppercase}.ttl .no{text-align:right;font-size:11px;color:#5a6a74}
.box{border:1px solid #dde4e0;border-radius:8px;padding:10px 12px;margin-bottom:12px}.kv{display:flex;flex-wrap:wrap;gap:6px 24px}.kv div{min-width:140px}.kv span{display:block;font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:#8a9ba8}
table{width:100%;border-collapse:collapse}th{background:${a};color:#fff;text-align:left;padding:7px 9px;font-size:11px}td{padding:7px 9px;border-bottom:1px solid #e6ece9}td.r,th.r{text-align:right}
tr.t td{font-weight:700;border-top:2px solid ${a};border-bottom:0}.big{font-size:20px;font-weight:700;color:${a}}.row2{display:flex;gap:14px;align-items:center;justify-content:space-between}
.qr{width:92px;height:92px;flex:none}.qr svg{width:92px;height:92px}.note{font-size:10.5px;color:#5a6a74}.ft{margin-top:18px;padding-top:10px;border-top:1px solid #dde4e0;text-align:center;color:#64748b;font-size:9.5px}
.ft .pw{margin-bottom:6px}.ft .pr{margin-top:6px;opacity:.9}.ft img{margin:0 4px}.ok{color:#00a07a}.bad{color:#e84545}`;

function header(b: Brand): string {
  const mark = b.logo ? `<img class="lg" alt="" src="${b.logo}"/>` : `<div class="mono">${esc(initials(b.schoolName))}</div>`;
  const line = [b.address, b.phone, b.email].filter(Boolean).map(esc).join(" · ");
  return `<div class="hd">${mark}<div><h1>${esc(b.schoolName)}</h1>${b.tagline ? `<p><i>${esc(b.tagline)}</i></p>` : ""}${line ? `<p>${line}</p>` : ""}</div></div>`;
}
export function footer(b: Brand): string {
  const others = (["myRegister", "myChama", "plotYangu", "pay", "desk"] as const).map((k) => png(BRAND_LOGOS[k].png, 14)).join("");
  return `<div class="ft">${b.footerNote ? `<div style="margin-bottom:6px">${esc(b.footerNote)}</div>` : ""}<div class="pw">Powered by ${png(SHULE_YANGU_LOGO_PNG, 20)} a ${png(BRAND_LOGOS.samuhia.png, 20)} product</div><div class="pr">${others}</div></div>`;
}
const page = (b: Brand, title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS(okColour(b.accent) ? b.accent : DEFAULT_ACCENT)}</style></head><body><div class="pg">${header(b)}${body}${footer(b)}</div></body></html>`;

export interface ReceiptView {
  receiptNo: string; verifyCode: string; paidAt: number; studentName: string; admissionNo: string; classCode: string; amountMinor: number; parentExtraMinor: number;
  chargedMinor: number; allocations: { name: string; appliedMinor: number }[]; creditAddedMinor: number; balanceAfterMinor: number; payerPhoneLast4: string;
}
export function receiptHtml(b: Brand, r: ReceiptView, qrSvg: string): string {
  const rows = r.allocations.map((a) => `<tr><td>${esc(a.name || "Fees")}</td><td class="r">${kes(a.appliedMinor)}</td></tr>`).join("")
    + (r.creditAddedMinor > 0 ? `<tr><td>Credit kept on account</td><td class="r">${kes(r.creditAddedMinor)}</td></tr>` : "");
  return page(b, `Receipt ${r.receiptNo}`, `
<div class="ttl"><h2>Fee receipt</h2><div class="no">No. <b>${esc(r.receiptNo)}</b><br>${esc(date(r.paidAt))}, ${esc(time(r.paidAt))}</div></div>
<div class="box kv"><div><span>Student</span><b>${esc(r.studentName)}</b></div><div><span>Admission no.</span>${esc(r.admissionNo)}</div><div><span>Class</span>${esc(r.classCode)}</div><div><span>Paid from</span>M-PESA ending ${esc(r.payerPhoneLast4)}</div></div>
<table><thead><tr><th>Paid towards</th><th class="r">Amount</th></tr></thead><tbody>${rows}<tr class="t"><td>Total applied to fees</td><td class="r">${kes(r.amountMinor)}</td></tr></tbody></table>
${r.parentExtraMinor > 0 ? `<p class="note">Transaction cost paid by the payer: ${kes(r.parentExtraMinor)} (total charged ${kes(r.chargedMinor)}).</p>` : ""}
<div class="box row2" style="margin-top:12px"><div><span class="note">Balance after this payment</span><div class="big">${kes(r.balanceAfterMinor)}</div></div>
<div class="row2" style="gap:10px"><div class="note" style="text-align:right">Scan to verify<br>or enter code<br><b style="font-size:13px;letter-spacing:1px">${esc(r.verifyCode)}</b></div><div class="qr">${qrSvg}</div></div></div>
<p class="note">This receipt is valid only when it verifies online. Check at pay.samuhia.co.ke/v/${esc(r.receiptNo)}.${esc(r.verifyCode)}</p>`);
}

export interface StructureView { termLabel: string; classCode: string; items: { name: string; amountMinor: number }[]; dueAt: number; payCode?: string; whatsapp?: string }
export function structureHtml(b: Brand, s: StructureView): string {
  const total = s.items.reduce((n, i) => n + i.amountMinor, 0);
  return page(b, `Fee structure ${s.classCode}`, `
<div class="ttl"><h2>Fee structure</h2><div class="no">${esc(s.termLabel)}<br>${esc(s.classCode)}</div></div>
<table><thead><tr><th>Item</th><th class="r">Amount</th></tr></thead><tbody>${s.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="r">${kes(i.amountMinor)}</td></tr>`).join("")}<tr class="t"><td>Total per student</td><td class="r">${kes(total)}</td></tr></tbody></table>
<div class="box" style="margin-top:12px"><span class="note">Due date</span><div class="big">${esc(date(s.dueAt))}</div></div>
${s.payCode ? `<div class="box"><b>How to pay</b><p class="note" style="margin:4px 0 0">Pay on WhatsApp: message <b>${esc(s.whatsapp || WHATSAPP_NUMBER)}</b> (${esc(WHATSAPP_SHORT)}), choose <b>Shule Yangu</b> &rarr; <b>Pay fees</b>. School code: <b style="font-size:14px;letter-spacing:1px">SY-${esc(s.payCode)}</b>. You pay by M-PESA and get a receipt by SMS.</p></div>` : ""}
<p class="note">Part-payments are welcome. Each payment is applied to the oldest fee first. Fees may be adjusted for individual students.</p>`);
}

export function verifyHtml(b: Brand | null, v: { valid: boolean; receiptNo?: string; studentMasked?: string; amountMinor?: number; paidAt?: number }): string {
  const brand: Brand = b ?? { schoolName: "Shule Yangu receipt check", accent: DEFAULT_ACCENT };
  return page(brand, "Receipt check", v.valid
    ? `<div class="box" style="margin-top:16px"><div class="big ok">&#10003; Genuine receipt</div><div class="kv" style="margin-top:8px"><div><span>Receipt</span>${esc(v.receiptNo)}</div><div><span>Student</span>${esc(v.studentMasked)}</div><div><span>Amount</span>${kes(v.amountMinor ?? 0)}</div><div><span>Date</span>${esc(date(v.paidAt ?? 0))}</div></div></div>`
    : `<div class="box" style="margin-top:16px"><div class="big bad">&#10007; Not verified</div><p class="note">We could not match this receipt number and code. Please check them again, or ask the school.</p></div>`);
}
