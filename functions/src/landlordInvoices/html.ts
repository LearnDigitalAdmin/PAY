// A4 invoice. The <!--sig/id/date:role--> markers are filled by signing/render.composeHtml.
import { lineMinor, lineSplit, manualMinor, thirdOf, type Item, type Payment, type Payout } from "./calc";

export interface Issuer { name: string; address: string; phone: string; email: string; pin: string; accent: string; logo: string }
export interface Doc {
  number: string; status: string; issuedOn: string; dueDate: string; propertyName: string; notes: string; payTo: string; vatPct: number;
  landlord: { name: string; phone: string; email: string; kraPin: string };
  items: Item[]; payments: Payment[]; payouts?: Payout[]; feeType?: string; subtotalMinor: number; vatMinor: number; totalMinor: number; deductedMinor: number; version: number;
}
const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (m: number): string => (m / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const METHOD: Record<string, string> = { mpesa: "M-Pesa", bank: "Bank", cash: "Cash", cheque: "Cheque", rent_deduction: "Deducted from rent", advance: "Advance applied" };

const head = `<thead><tr><th>DESCRIPTION</th><th class="r">QTY</th><th class="r">UNIT PRICE (KES)</th><th class="r">AMOUNT (KES)</th></tr></thead>`;
const VAT: Record<string, string> = { inclusive: "VAT included", exclusive: "plus VAT", exempt: "VAT exempt" };
function linesHtml(d: Doc): string {
  const table = (items: Item[]) => `<table class="items">${head}<tbody>${items.map((i) => {
    const note = [i.detail, i.kind === "third_party" ? `Paid to: ${i.payee}` : VAT[i.vat ?? ""]].filter(Boolean).map(esc).join(" · ");
    return `<tr><td><b>${esc(i.description)}</b>${note ? `<div class="m">${note}</div>` : ""}</td><td class="r">${i.qty}</td><td class="r">${money(i.unitMinor)}</td><td class="r">${money(lineMinor(i))}</td></tr>`; }).join("")}</tbody></table>`;
  const third = d.items.filter((i) => i.kind === "third_party"), own = d.items.filter((i) => i.kind !== "third_party");
  if (!third.length) return table(own);
  return `${own.length ? `<div class="cap">Our goods and services</div>${table(own)}` : ""}<div class="box"><div class="cap">Third-party costs we handle on your behalf</div>${table(third)}</div>`;
}
function summary(d: Doc): string {
  const row = (k: string, v: number) => `<tr><td>${k}</td><td class="r">${money(v)}</td></tr>`;
  const third = thirdOf(d);
  if (!d.items.some((i) => i.kind)) return row("Subtotal", d.subtotalMinor) + (d.vatPct ? row(`VAT (${d.vatPct}%)`, d.vatMinor) : "") + row("<b>Total</b>", d.totalMinor);
  const ownNet = d.items.filter((i) => i.kind !== "third_party").reduce((s, i) => s + lineSplit(i, d.vatPct).netMinor, 0);
  return row("Our charges excl. VAT", ownNet) + (d.vatMinor ? row(`VAT (${d.vatPct}%)`, d.vatMinor) : "") + (third ? row("Third-party costs", third) : "") + row("<b>Total</b>", d.totalMinor);
}
function payoutsHtml(d: Doc): string {
  const p = (d.payouts ?? []).filter((x) => !x.reversed && x.kind === "third_party");
  if (!p.length) return "";
  return `<div class="box"><div class="cap">Paid to third parties</div><table>${p.map((x) => `<tr><td class="m" style="width:90px">${esc(x.date)}</td><td>${esc(x.to)} · ${esc(METHOD[x.method] ?? x.method)}${x.ref ? ` · ${esc(x.ref)}` : ""}</td><td class="r">${money(x.amountMinor)}</td></tr>`).join("")}</table></div>`;
}

export function invoiceHtml(d: Doc, b: Issuer, qr: string, link: string): string {
  const a = /^#[0-9a-fA-F]{6}$/.test(b.accent) ? b.accent : "#0F4C5C";
  const paid = manualMinor(d.payments) + d.deductedMinor, balance = Math.max(0, d.totalMinor - paid);
  const stamp = d.status === "draft" ? "DRAFT" : d.status === "void" ? "VOID" : balance === 0 ? "PAID" : paid > 0 ? "PARTIALLY PAID" : "UNPAID";
  const logo = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.logo) ? `<img src="${b.logo}" style="max-height:48px;max-width:180px"><br>` : "";
  const sum = (k: string, v: string, strong = false) => `<tr class="${strong ? "s" : ""}"><td>${k}</td><td class="r">${v}</td></tr>`;
  const sign = (role: "agency" | "landlord", title: string, name: string) => `<div class="sg"><div class="line"><!--sig:${role}--></div><b>${esc(name)}</b><br>${title}<br>ID: <!--id:${role}-->________<br>Date: <!--date:${role}-->________</div>`;
  const pays = [...d.payments.filter((p) => !p.reversed).map((p) => [p.date, `${METHOD[p.method] ?? p.method}${p.ref ? ` · ${p.ref}` : ""}`, p.amountMinor] as const),
    ...(d.deductedMinor ? [["", "Deducted from rent collected", d.deductedMinor] as const] : [])];
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{font:11px/1.45 Arial,Helvetica,sans-serif;color:#17202A;margin:0}table{width:100%;border-collapse:collapse}
.top,.meta{display:flex;justify-content:space-between;gap:16px}.top{border-bottom:3px solid ${a};padding-bottom:12px}.h{font-size:19px;font-weight:700;color:${a}}
.m{color:#6B7682}.r{text-align:right}.cap{font-size:9px;font-weight:700;color:#6B7682;text-transform:uppercase;letter-spacing:.5px}
.pill{display:inline-block;padding:3px 10px;border-radius:10px;background:#F3F6F8;color:${a};font-weight:700;font-size:9px}
.meta{margin:14px 0}.items th{background:${a};color:#fff;font-size:9px;text-align:left;padding:7px 8px}.items th.r{text-align:right}
.items td{padding:8px;border-bottom:1px solid #DDE3E8;vertical-align:top}.items tr{page-break-inside:avoid}thead{display:table-header-group}
.tot{width:46%;margin:8px 0 0 auto}.tot td{padding:3px 8px}.tot .s td{background:${a};color:#fff;font-weight:700;font-size:14px;padding:8px}
.box{margin-top:16px;page-break-inside:avoid}.signs{display:flex;gap:40px;margin-top:44px;page-break-inside:avoid}
.sg{width:220px}.line{height:48px;border-bottom:1px solid #17202A;margin-bottom:4px}
.ver{display:flex;gap:10px;align-items:center;margin-top:22px;border-top:1px solid #DDE3E8;padding-top:10px;page-break-inside:avoid}</style></head><body>
<div class="top"><div>${logo}<div class="h">${esc(b.name)}</div><div class="m">${[b.address, b.phone, b.email, b.pin && `PIN: ${b.pin}`].filter(Boolean).map(esc).join("<br>")}</div></div>
<div class="r"><div style="font-size:28px;font-weight:700">INVOICE</div><div>${esc(d.number)}${d.version > 1 ? ` · rev ${d.version}` : ""}</div><span class="pill">${stamp}</span></div></div>
<div class="meta"><div><div class="cap">Bill to (landlord)</div><b>${esc(d.landlord.name)}</b><div class="m">${[d.landlord.email, d.landlord.phone, d.landlord.kraPin && `PIN: ${d.landlord.kraPin}`].filter(Boolean).map(esc).join("<br>")}</div></div>
<div><div class="cap">Property</div><b>${esc(d.propertyName)}</b></div>
<div class="r"><span class="m">Issued</span> <b>${esc(d.issuedOn || "-")}</b><br><span class="m">Due</span> <b>${esc(d.dueDate)}</b></div></div>
${linesHtml(d)}
<table class="tot">${summary(d)}${paid ? sum("Less: paid / deducted", `-${money(paid)}`) : ""}${sum("Balance due", `KES ${money(balance)}`, true)}</table>
${payoutsHtml(d)}
${pays.length ? `<div class="box"><div class="cap">Payments and credits</div><table>${pays.map(([dt, m, v]) => `<tr><td class="m" style="width:90px">${esc(dt)}</td><td>${esc(m)}</td><td class="r">${money(v)}</td></tr>`).join("")}</table></div>` : ""}
${d.payTo ? `<div class="box"><div class="cap">How to pay</div>${esc(d.payTo).replace(/&#10;/g, "<br>")}</div>` : ""}
${d.notes ? `<div class="box"><div class="cap">Notes</div>${esc(d.notes).replace(/&#10;/g, "<br>")}</div>` : ""}
<div class="signs">${sign("agency", "For the issuer", b.name)}${sign("landlord", "Landlord", d.landlord.name)}</div>
${qr ? `<div class="ver"><img src="${qr}" width="66" height="66"><div><b>Verify this invoice</b><br><span class="m">Scan, or open ${esc(link)} to get the copy we hold.</span></div></div>` : ""}
</body></html>`;
}
