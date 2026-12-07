// Signed, QR-verifiable credit report (PDF). Same pipeline as payment receipts: HMAC-signed facts, a registry doc keyed by the
// verification code, and the public verifier (PMS verifyReceipt) that checks the registry. Two types:
//   "tenant"    PYC-  the tenant's own report (OTP + KES 200). Downloadable by anyone holding the code: the tenant shares it.
//   "screening" PYS-  a landlord's screening of a tenant ID (KES 100). Verifiable, never downloadable from the public page.
import * as admin from "firebase-admin";
import QRCode from "qrcode";
import { bundleSecret } from "../secretsBundle";
import { BRAND_LOGOS, type BrandLogoKey } from "./brandAssets";
import { GRADE_TEXT, type CreditResult, type Health, type Rated } from "./engine";
import { esc, idLast, maskName, reportCode, safeEqual, sha256, signReport, type ReportFacts, type ReportType } from "./reportCore";
import { REPORT_VALID_DAYS } from "./constants";

const SIGNING_KEY = bundleSecret("RECEIPT_SIGNING_KEY");
const VERIFY_URL = process.env.RECEIPT_VERIFY_URL || "https://plot-check.samuhia.co.ke";
const ACCENT = "#7A3E8E";

const logo = (k: BrandLogoKey, h: number) => `<img alt="" style="height:${h}px" src="data:image/png;base64,${BRAND_LOGOS[k].png}">`;
const kes = (n: number) => `KES ${Math.round(n).toLocaleString("en-KE")}`;
const fmt = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "Africa/Nairobi" });
const monthLabel = (m: string) => { const [y, mo] = m.split("-").map(Number); return y && mo ? new Date(Date.UTC(y, mo - 1, 1)).toLocaleString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }) : m; };
const STATUS: Record<string, string> = { early: "Early", on_time: "On time", late: "Late", partial: "Partly paid", unpaid: "Unpaid", pending: "Not yet due" };
const TONE: Record<string, string> = { early: "#15803d", on_time: "#15803d", late: "#b45309", partial: "#c2410c", unpaid: "#b91c1c", pending: "#6b7280" };

export interface ReportView {
  type: ReportType; code: string; qrSvg: string; verifyHost: string; issuedAt: number; validUntil: number; name: string; idMasked: string;
  result: CreditResult; health: Health; lastActivityAt: number | null;
}

function dayCell(r: Rated): string {
  if (r.status === "early") return `${r.daysEarly}d early`;
  if (r.status === "on_time") return "on the day";
  if (r.status === "late") return `${r.dpd}d late`;
  if (r.status === "partial" || r.status === "unpaid") return `${r.dpd}d overdue`;
  return "-";
}

function gauge(score: number): string {
  const x = 12 + ((score - 300) / 550) * 276;
  return `<svg viewBox="0 0 300 30" width="100%" height="30"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#dc2626"/><stop offset=".4" stop-color="#f59e0b"/><stop offset=".7" stop-color="#84cc16"/><stop offset="1" stop-color="#15803d"/></linearGradient></defs>
<rect x="12" y="11" width="276" height="8" rx="4" fill="url(#g)"/><circle cx="${x.toFixed(1)}" cy="15" r="7" fill="#fff" stroke="#17191f" stroke-width="2.5"/>
<text x="12" y="28" font-size="7" fill="#6b7280">300</text><text x="288" y="28" font-size="7" fill="#6b7280" text-anchor="end">850</text></svg>`;
}

export function reportHtml(v: ReportView): string {
  const r = v.result, m = r.metrics, h = v.health, tenant = v.type === "tenant";
  const title = tenant ? "TENANT CREDIT REPORT" : "TENANT SCREENING SUMMARY";
  const tone = tenant ? (r.score! >= 680 ? "#15803d" : r.score! >= 560 ? "#b45309" : "#b91c1c") : (h.score >= 70 ? "#15803d" : h.score >= 40 ? "#b45309" : "#b91c1c");
  const bar = (label: string, pct: number) => `<div class="bar"><div class="bl"><span>${esc(label)}</span><b>${pct}%</b></div><div class="bt"><i style="width:${pct}%"></i></div></div>`;
  const kpi = (k: string, val: string, sub = "") => `<div class="k"><small>${esc(k)}</small><b>${esc(val)}</b>${sub ? `<em>${esc(sub)}</em>` : ""}</div>`;
  const reasons = [...r.reasons.filter((x) => x.impact === "negative"), ...r.reasons.filter((x) => x.impact === "positive")].slice(0, 7)
    .map((x) => `<li class="${x.impact}"><b>${esc(x.code)}</b> ${esc(x.text)}</li>`).join("");
  const rows = r.rows.filter((x) => x.status !== "pending").slice(-24).reverse();
  const table = rows.map((x) => `<tr><td>${esc(monthLabel(x.month))}${x.verified ? "" : " *"}</td><td>${esc(x.due)}</td><td class="n">${esc(kes(x.billed))}</td><td class="n">${esc(kes(x.paid))}</td><td>${esc(x.settled ?? "-")}</td><td>${esc(dayCell(x))}</td><td style="color:${TONE[x.status]};font-weight:700">${esc(STATUS[x.status])}</td></tr>`).join("");
  const unverified = rows.some((x) => !x.verified);
  const foot = `<div class="ft"><div class="a"><span>Powered by</span>${logo("plotYangu", 22)}<span>a Samuhia product</span>${logo("samuhia", 22)}</div>
<div class="b"><span>Also by Samuhia</span>${logo("myChama", 17)}${logo("myRegister", 17)}${logo("desk", 17)}${logo("pay", 17)}</div></div>`;
  const head = (n: number) => `<div class="bar0"></div><div class="hd"><div>${logo("plotYangu", 34)}</div><div class="t"><h1>${title}</h1><div class="n">${esc(v.code)}</div><span class="chip">VALID UNTIL ${esc(fmt(v.validUntil).toUpperCase())}</span></div></div><div class="pn">Page ${n} of 2</div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)} ${esc(v.code)}</title><style>
@page{size:A4;margin:0}*{box-sizing:border-box;margin:0;padding:0}:root{--a:${ACCENT};--ink:#17191f;--mut:#6b7280;--hair:#e5e7eb}
html,body{width:210mm;font-family:'Open Sans',Arial,Helvetica,sans-serif;color:var(--ink);font-size:10px}
.pg{position:relative;width:210mm;height:297mm;padding:0 14mm;overflow:hidden;page-break-after:always}.pg:last-child{page-break-after:auto}
.bar0{position:absolute;left:0;top:0;right:0;height:2mm;background:var(--a)}.hd{display:flex;justify-content:space-between;align-items:flex-start;padding-top:12mm}
.t{text-align:right}.t h1{font-size:19px;letter-spacing:.5px;color:var(--a)}.t .n{font-weight:700;margin-top:3px;font-size:11px;font-family:'Courier New',monospace}
.chip{display:inline-block;margin-top:6px;padding:3px 9px;font-weight:700;font-size:8px;color:#15803d;background:#dcfce7;border-radius:3px}.pn{position:absolute;right:14mm;top:6mm;font-size:7px;color:var(--mut)}
.sub{margin-top:7mm;display:grid;grid-template-columns:repeat(4,1fr);gap:6mm;border-top:1px solid var(--hair);border-bottom:1px solid var(--hair);padding:4mm 0}
.sub small{display:block;color:var(--mut);font-size:7.5px;letter-spacing:.8px;font-weight:700}.sub b{font-size:10.5px}
.hero{margin-top:6mm;display:grid;grid-template-columns:62mm 1fr;gap:8mm;align-items:center;border:1px solid var(--hair);border-radius:6px;padding:6mm 7mm}
.sc{text-align:center}.sc .v{font-size:54px;font-weight:700;color:${tone};line-height:1}.sc small{color:var(--mut);font-size:9px}.sc .g{display:inline-block;margin-top:5px;padding:4px 12px;border-radius:4px;background:${tone};color:#fff;font-weight:700;font-size:11px}
.hero p{margin-top:6px;color:var(--mut);font-size:9px;line-height:1.5}.hero .rec{font-weight:700;color:var(--ink)}
.kp{margin-top:6mm;display:grid;grid-template-columns:repeat(4,1fr);gap:3mm}.k{border:1px solid var(--hair);border-radius:5px;padding:3.5mm}.k small{display:block;color:var(--mut);font-size:7.5px;letter-spacing:.6px;font-weight:700}.k b{display:block;font-size:15px;margin-top:2px}.k em{display:block;font-style:normal;color:var(--mut);font-size:8px;margin-top:1px}
.two{margin-top:6mm;display:grid;grid-template-columns:1fr 1fr;gap:8mm}.two h3,.sec h3{font-size:8px;letter-spacing:1.2px;color:var(--mut);padding-bottom:4px;border-bottom:1px solid var(--hair);margin-bottom:6px}
.bar{margin-bottom:5px}.bl{display:flex;justify-content:space-between;font-size:9px}.bt{height:5px;background:#eef0f3;border-radius:3px;margin-top:2px}.bt i{display:block;height:5px;border-radius:3px;background:var(--a)}
ul{list-style:none}li{font-size:9px;line-height:1.45;padding:3px 0 3px 8px;border-left:3px solid var(--hair);margin-bottom:3px}li.negative{border-color:#dc2626}li.positive{border-color:#16a34a}li b{font-family:'Courier New',monospace;color:var(--mut);margin-right:3px}
.ver{position:absolute;left:14mm;right:14mm;bottom:46mm;display:flex;gap:8mm;align-items:center;border:1px solid var(--hair);border-radius:6px;padding:5mm}.qr svg{width:24mm;height:24mm;display:block}
.ver .c{font-size:16px;font-weight:700;letter-spacing:1.5px;font-family:'Courier New',monospace;margin:3px 0}.ver p{color:var(--mut);font-size:8.5px;line-height:1.5}.ver .h{font-weight:700;font-size:9px;letter-spacing:.8px}
.sec{margin-top:16mm}table{width:100%;border-collapse:collapse;font-size:8.5px}th{text-align:left;color:var(--mut);font-size:7.5px;letter-spacing:.6px;padding:4px 3px;border-bottom:1px solid var(--ink)}td{padding:3.6px 3px;border-bottom:1px solid var(--hair)}td.n{text-align:right}th:nth-child(3),th:nth-child(4){text-align:right}
.note{margin-top:4mm;color:var(--mut);font-size:8px;line-height:1.55}.meth{margin-top:5mm;font-size:8px;color:var(--mut);line-height:1.55}.meth b{color:var(--ink)}
.ft{position:absolute;left:14mm;right:14mm;bottom:9mm;border-top:1px solid var(--hair);padding-top:6px;color:var(--mut);font-size:7px;text-align:center}
.ft .a,.ft .b{display:flex;align-items:center;justify-content:center;gap:8px}.ft .a{margin-bottom:6px}.ft .b{gap:12px}.ft img{display:block}
</style></head><body>
<div class="pg">${head(1)}
<div class="sub"><div><small>${tenant ? "TENANT" : "TENANT (MASKED)"}</small><b>${esc(v.name)}</b></div><div><small>ID NUMBER</small><b>${esc(v.idMasked)}</b></div><div><small>REPORT DATE</small><b>${esc(fmt(v.issuedAt))}</b></div><div><small>DATA AS AT</small><b>${esc(fmt(r.asOf))}</b></div></div>
${tenant ? `<div class="hero"><div class="sc"><small>CREDIT SCORE</small><div class="v">${r.score}</div>${gauge(r.score!)}<span class="g">${esc(r.grade!)} · ${esc(GRADE_TEXT[r.grade!])}</span></div>
<div><b style="font-size:12px">${esc(r.risk!.toUpperCase())} RISK</b>
<p>Built from ${r.months} month${r.months === 1 ? "" : "s"} of rent bills that have fallen due. Each bill is judged by the day it was fully paid against its due date, so early, on-time, late, partly paid and unpaid rent all count. ${r.capped ? `Score limited: ${esc(r.capped)}.` : ""}</p>
<p>Data health <b>${h.score}/100</b> (${esc(h.band)}): freshness ${h.freshnessPts}/50${h.ageDays === null ? "" : `, last activity ${h.ageDays} day${h.ageDays === 1 ? "" : "s"} ago`}; history ${h.historyPts}/50 (${h.months} month${h.months === 1 ? "" : "s"}).</p></div></div>`
: `<div class="hero"><div class="sc"><small>DATA HEALTH</small><div class="v">${h.score}</div><span class="g">${esc(h.band.toUpperCase())}</span></div>
<div><b style="font-size:12px">${r.months} MONTH${r.months === 1 ? "" : "S"} OF RENT RECORDED</b>
<p>This is the rent payment record for the tenant, as screening data: each bill is judged by the day it was fully paid against its due date. It is not a credit score and not a lending decision. The compiled credit report is issued only to the tenant.</p>
<p>Freshness ${h.freshnessPts}/50${h.ageDays === null ? "" : `, last activity ${h.ageDays} day${h.ageDays === 1 ? "" : "s"} ago`}; history ${h.historyPts}/50 (${h.months} month${h.months === 1 ? "" : "s"}). ${r.basis !== "platform" ? "Includes history typed in by the requester, which is unverified." : ""}</p></div></div>`}
<div class="kp">${kpi("PAID ON TIME OR EARLY", `${Math.round(m.onTimeRate * 100)}%`, `${Math.round(m.earlyRate * 100)}% paid early`)}${kpi("PAID LATE", `${Math.round(m.lateRate * 100)}%`, `avg ${m.avgDpd}d, worst ${m.maxDpd}d`)}${kpi("PART-PAID AT DUE DATE", `${Math.round(m.partialRate * 100)}%`, `avg ${Math.round(m.avgPaidRatioAtDue * 100)}% paid by due`)}${kpi("OVERDUE NOW", kes(m.openAmount), m.openCount ? `${m.openCount} bill${m.openCount === 1 ? "" : "s"}, oldest ${m.maxOpenDpd}d` : "nothing overdue")}</div>
<div class="two"><div>${tenant ? `<h3>SCORE COMPONENTS</h3>${bar("Payment history (40%)", r.components.history)}${bar("Current standing (25%)", r.components.standing)}${bar("Amount collected (10%)", r.components.capacity)}${bar("History length (10%)", r.components.depth)}${bar("Behaviour & trend (10%)", r.components.behavior)}${bar("Severe delinquency (5%)", r.components.severity)}`
  : `<h3>PAYMENT PATTERN</h3>${bar("Paid on time or early", Math.round(m.onTimeRate * 100))}${bar("Paid within 3 days of the due date", Math.round(m.graceRate * 100))}${bar("Paid late", Math.round(m.lateRate * 100))}${bar("Part-paid by the due date", Math.round(m.partialRate * 100))}${bar("Rent collected", Math.round(m.collectionRate * 100))}`}</div>
<div><h3>${tenant ? "KEY FACTORS" : "OBSERVATIONS"}</h3><ul>${reasons}</ul></div></div>
<div class="ver"><div class="qr">${v.qrSvg}</div><div><div class="h">VERIFY THIS REPORT</div><div class="c">${esc(v.code)}</div>
<p>Scan the QR code or open ${esc(v.verifyHost)} and enter the code. The document is genuine only if ${tenant ? "the score, grade" : "the data health, months"} and dates there match this page. It is digitally signed; any alteration is detectable. Valid for ${REPORT_VALID_DAYS} days from the report date.</p></div></div>
${foot}</div>
<div class="pg">${head(2)}
<div class="sec"><h3>RENT PAYMENT RECORD (LATEST ${rows.length} BILLS FALLEN DUE)</h3><table><thead><tr><th>MONTH</th><th>DUE</th><th>BILLED</th><th>PAID</th><th>FULLY PAID ON</th><th>TIMING</th><th>STATUS</th></tr></thead><tbody>${table}</tbody></table>
${unverified ? `<div class="note">* Supplied by the person requesting this report and not verified by the platform. Counted at half weight, and a score based wholly on such data is capped.</div>` : ""}</div>
${tenant ? `<div class="meth"><b>How the score is made (${esc(r.modelVersion)}).</b> Scale 300 to 850. Payment history 40%, current standing (overdue amount and age) 25%, amount collected 10%, history length 10%, behaviour and trend 10%, severe delinquency 5%. Newer bills weigh more than older ones. Files with under 12 months of history cannot reach the top bands. Overdue rent caps the score at 640, 580 or 520 once 30, 60 or 90 days late. Grades: A 750+, B 680+, C 600+, D 520+, E below.</div>`
  : `<div class="meth"><b>How to read this.</b> Timing is counted in days against each bill's due date: early, on the day, or late by 1 to 3, 4 to 7, 8 to 14, 15 to 30, 31 to 60, 61 to 90 and over 90 days. Part-paid means less than the full bill was paid by the due date. Data health combines how recent the record is (50) with how many months it covers (50).</div>`}
<div class="note">${tenant ? "This report was issued to the tenant named on page 1 after verification by a code sent to the mobile number the landlord holds for them, and may be shared by the tenant with a lender." : "This summary was produced for a landlord or agent assessing a tenancy application and is not a public record. It carries no credit score; only the tenant can obtain their credit report."} It summarises rent payment records that participating landlords keep in Plot Yangu, as at the date shown. It is not a guarantee of future payment behaviour and is not a lending decision; the lender remains responsible for its own assessment. Landlord names and contact details are not disclosed. Report date ${esc(fmt(v.issuedAt))}.</div>
${foot}</div></body></html>`;
}

// One Chromium per warm instance. JS off, no network: the HTML is fully self-contained.
let browserP: Promise<import("puppeteer-core").Browser> | null = null;
async function getBrowser() {
  if (browserP) { const b = await browserP.catch(() => null); if (b?.connected) return b; browserP = null; }
  browserP = (async () => {
    const [{ default: puppeteer }, { default: chromium }] = await Promise.all([import("puppeteer-core"), import("@sparticuz/chromium")]);
    return puppeteer.launch({ args: [...chromium.args, "--font-render-hinting=none"], executablePath: await chromium.executablePath(), headless: true });
  })();
  return browserP;
}
export async function renderPdf(html: string): Promise<Buffer> {
  const page = await (await getBrowser()).newPage();
  try {
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on("request", (rq) => (/^(data:|about:)/.test(rq.url()) ? void rq.continue() : void rq.abort()));
    await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
    return Buffer.from(await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true }));
  } finally { await page.close().catch(() => undefined); }
}

export interface IssueInput { type: ReportType; orderId: string; subjectKey: string; id: string; name: string; result: CreditResult; health: Health; lastActivityAt: number | null; nowMs: number }
export interface Issued { code: string; pdf: Buffer; pdfPath: string; facts: ReportFacts }

/** Signs, registers and renders one report. The code is derived from the facts (which include the order id), so a retry maps to the same report. */
export async function issueReport(db: admin.firestore.Firestore, i: IssueInput): Promise<Issued> {
  const key = SIGNING_KEY.value();
  if (!key) throw new Error("Receipt signing is not configured (RECEIPT_SIGNING_KEY)");
  const r = i.result; if (r.score === null || !r.grade || !r.risk) throw new Error("No data to report");
  const tenant = i.type === "tenant";
  const issuedAt = i.nowMs, validUntil = issuedAt + REPORT_VALID_DAYS * 86_400_000;
  const facts: ReportFacts = {
    v: 1, type: i.type, orderId: i.orderId, subjectRef: i.subjectKey.slice(0, 16), score: tenant ? r.score : 0, grade: tenant ? r.grade : "-", risk: tenant ? r.risk : "-", health: i.health.score, months: r.months,
    asOf: new Date(r.asOf).toISOString(), issuedAt: new Date(issuedAt).toISOString(), validUntil: new Date(validUntil).toISOString(), model: r.modelVersion, basis: r.basis,
    nameMasked: maskName(i.name), idLast: idLast(i.id),
  };
  const code = reportCode(key, facts), signature = signReport(key, facts);
  const ref = db.collection("creditReportRegistry").doc(code);
  const existing = await ref.get();
  if (existing.exists) {   // retry of the same order: hand back the stored PDF
    const d = existing.data()!;
    if (!safeEqual(String(d.signature), signature)) throw new Error("Registry signature mismatch");
    const [buf] = await admin.storage().bucket().file(String(d.pdfPath)).download();
    return { code, pdf: buf, pdfPath: String(d.pdfPath), facts: d.facts as ReportFacts };
  }
  const qrSvg = await QRCode.toString(`${VERIFY_URL}?c=${code}`, { type: "svg", margin: 0, errorCorrectionLevel: "M", color: { dark: "#17191f", light: "#ffffff" } });
  const html = reportHtml({
    type: i.type, code, qrSvg, verifyHost: VERIFY_URL.replace(/^https?:\/\//, ""), issuedAt, validUntil, name: i.type === "tenant" ? i.name : maskName(i.name),
    idMasked: `••••${idLast(i.id)}`, result: r, health: i.health, lastActivityAt: i.lastActivityAt,
  });
  const pdf = await renderPdf(html);
  const pdfPath = `creditReports/${code}.pdf`;
  await admin.storage().bucket().file(pdfPath).save(pdf, { contentType: "application/pdf", resumable: false });
  await ref.create({ facts, signature, type: i.type, pdfSha256: sha256(pdf), pdfPath, issuerName: "Plot Yangu by Samuhia", issuedAt: admin.firestore.FieldValue.serverTimestamp(), validUntil, revoked: false });
  return { code, pdf, pdfPath, facts };
}
