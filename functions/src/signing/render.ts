// Places signatures and stamps. A generated document declares WHERE signing goes:
//   pdf-lib PDFs  -> PDF keywords "sign:<base64 JSON [{p,page,x,y,w}]>" (x,y = left end of the signature line)
//   HTML PDFs     -> markers <!--sig:party-->, <!--id:party-->, <!--date:party-->
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import type { Role, SignDoc } from "./store";

export interface StampSpec { template: "circle" | "oval" | "rectangle"; top: string; center: string; bottom: string; color: "blue" | "red" | "black" | "purple" }
const COLORS = { blue: "#1d3f91", red: "#a8232a", black: "#1a1a1a", purple: "#5b2a86" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const kenyaDate = (iso: string): string => new Date(Date.parse(iso) + 3 * 3600e3).toISOString().slice(0, 10);

/** Premade templates. Only the text and colour come from the admin; no artwork is ever uploaded. */
export function stampSvg(s: StampSpec): { svg: string; w: number; h: number } {
  const c = COLORS[s.color]; const w = s.template === "circle" ? 300 : 360, h = s.template === "circle" ? 300 : 220;
  const cx = w / 2, cy = h / 2;
  const text = (y: number, t: string, size: number) => `<text x="${cx}" y="${y}" font-size="${Math.min(size, (w - 90) / Math.max(1, t.length) * 1.6)}" text-anchor="middle">${esc(t)}</text>`;
  let body: string;
  if (s.template === "rectangle") {
    body = `<rect x="5" y="5" width="${w - 10}" height="${h - 10}" rx="8" stroke-width="7" fill="none"/><rect x="17" y="17" width="${w - 34}" height="${h - 34}" rx="4" stroke-width="2" fill="none"/>${text(68, s.top, 28)}${text(cy + 14, s.center, 38)}${text(h - 42, s.bottom, 22)}`;
  } else {
    const rx = cx - 6, ry = cy - 6, tx = rx - 36, ty = ry - 36, bx = rx - 14, by = ry - 14;
    const fit = (t: string, rX: number, rY: number) => Math.min(26, (Math.PI * (rX + rY) / 2) * 0.85 / Math.max(1, t.length) * 1.55);
    body = `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" stroke-width="6" fill="none"/><ellipse cx="${cx}" cy="${cy}" rx="${rx - 46}" ry="${ry - 46}" stroke-width="2" fill="none"/>
<path id="t" d="M ${cx - tx} ${cy} A ${tx} ${ty} 0 0 1 ${cx + tx} ${cy}" fill="none" stroke="none"/><path id="b" d="M ${cx - bx} ${cy} A ${bx} ${by} 0 0 0 ${cx + bx} ${cy}" fill="none" stroke="none"/>
<text font-size="${fit(s.top, tx, ty)}" text-anchor="middle"><textPath href="#t" startOffset="50%">${esc(s.top)}</textPath></text>
<text font-size="${fit(s.bottom, bx, by)}" text-anchor="middle"><textPath href="#b" startOffset="50%">${esc(s.bottom)}</textPath></text>${text(cy + 10, s.center, 30)}`;
  }
  return { w, h, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="${c}" stroke="${c}" font-family="Arial,sans-serif" font-weight="700"><g stroke-width="0">${body.replace(/<(rect|ellipse)([^>]*?)stroke-width="(\d)"/g, '<$1$2style="stroke-width:$3px"')}</g></svg>` };
}

async function withPage<T>(fn: (page: import("puppeteer-core").Page) => Promise<T>): Promise<T> {
  const [{ default: puppeteer }, { default: chromium }] = await Promise.all([import("puppeteer-core"), import("@sparticuz/chromium")]);
  const browser = await puppeteer.launch({ args: chromium.args, executablePath: await chromium.executablePath(), headless: true });
  try { return await fn(await browser.newPage()); } finally { await browser.close(); }
}
export async function stampPng(spec: StampSpec): Promise<string> {
  const { svg, w, h } = stampSvg(spec);
  return withPage(async (page) => {
    await page.setViewport({ width: w, height: h });
    await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`, { waitUntil: "load" });
    return Buffer.from(await page.screenshot({ type: "png", omitBackground: true })).toString("base64");
  });
}

const img = (b64: string, style: string): string => `<img src="data:image/png;base64,${b64}" style="${style}"/>`;
/** Fills the markers of an HTML document with whoever has signed so far, then renders it. */
export async function composeHtml(html: string, doc: SignDoc): Promise<Buffer> {
  let out = html;
  for (const [role, party] of Object.entries(doc.parties)) {
    const s = party?.signed; if (!s) continue;
    out = out.replace(`<!--sig:${role}-->`, () => `<span style="position:relative;display:inline-block;min-width:170px;height:44px">${s.png ? img(s.png, "height:44px;max-width:170px") : ""}${s.stamp ? img(s.stamp, "position:absolute;left:110px;top:-30px;height:100px;opacity:.85") : ""}</span>`)
      .replace(new RegExp(`<!--id:${role}-->[^<]*`), (blank) => (s.idNo ? esc(s.idNo) : blank))
      .replace(new RegExp(`<!--date:${role}-->[^<]*`), () => kenyaDate(s.at));
  }
  return withPage(async (page) => {
    await page.setJavaScriptEnabled(false);
    await page.setContent(out, { waitUntil: "load", timeout: 30_000 });
    const footer = doc.footer ? { displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: doc.footer } : {};
    const side = doc.footer ? "16mm" : "15mm";
    return Buffer.from(await page.pdf({ format: "A4", printBackground: true, ...footer, margin: { top: "16mm", bottom: doc.footer ? "20mm" : "18mm", left: side, right: side } }));
  });
}

export interface Slot { p: Role; page: number; x: number; y: number; w: number }
export function readSlots(keywords: string | undefined): Slot[] {
  const m = /sign:([A-Za-z0-9+/=]+)/.exec(keywords ?? "");
  if (!m) return [];
  try { return (JSON.parse(Buffer.from(m[1], "base64").toString()) as Slot[]).slice(0, 8); } catch { return []; }
}
export async function composePdf(original: Buffer, doc: SignDoc): Promise<Buffer> {
  const pdf = await PDFDocument.load(original);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const slots = readSlots(pdf.getKeywords());
  for (const slot of slots) {
    const s = doc.parties[slot.p]?.signed; const page = pdf.getPages()[slot.page]; if (!s || !page) continue;
    if (s.stamp) {
      const st = await pdf.embedPng(Buffer.from(s.stamp, "base64")); const z = 82 / Math.max(st.width, st.height);
      page.drawImage(st, { x: slot.x + slot.w - st.width * z, y: slot.y - 8, width: st.width * z, height: st.height * z, opacity: 0.85 });
    }
    if (!s.png) continue;
    const sig = await pdf.embedPng(Buffer.from(s.png, "base64"));
    const k = Math.min(32 / sig.height, (slot.w * 0.6) / sig.width);
    page.drawImage(sig, { x: slot.x + 4, y: slot.y + 1, width: sig.width * k, height: sig.height * k });
    // cover the blank "Date: ____" line, then print who signed
    page.drawRectangle({ x: slot.x, y: slot.y - 45, width: slot.w, height: 14, color: rgb(1, 1, 1) });
    const line = `Signed ${kenyaDate(s.at)} by ${s.name}${s.idNo ? `, ID ${s.idNo}` : ""}`.replace(/[^\x20-\x7e]/g, "?");
    page.drawText(line, { x: slot.x, y: slot.y - 40, size: Math.min(8, (slot.w / font.widthOfTextAtSize(line, 8)) * 8), font });
  }
  return Buffer.from(await pdf.save());
}
