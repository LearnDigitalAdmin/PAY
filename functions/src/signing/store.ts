// Signing records: documents, single-purpose link tokens and party links. All collections are server-only
// (no client rule matches them, so Firestore denies by default). No callables here, so any module can import it.
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { plotDb } from "../mychama/config";

export const SIGN_DOCS = "signDocs", SIGN_TOKENS = "signTokens", PROFILES = "signProfiles", STAMPS = "signStamps", EVENTS = "signEvents";
export const SIGN_BASE = (process.env.SIGN_LINK_BASE || "https://pay.samuhia.co.ke/sign").replace(/\/+$/, "");
const DOC_TTL = 30 * 86_400_000, STAFF_TTL = 30 * 60_000;

export type Role = "tenant" | "landlord" | "agency";
export interface Signed { name: string; idNo: string; at: string; png: string; stamp?: string; ip: string; ua: string; phone: string }
export interface Signer { uid: string; name: string; phone: string; canStamp: boolean }
export interface SignDoc {
  id: string; kind: "lease" | "landlord" | "invoice"; refId: string; rootId: string; officeId: string; title: string; version: string;
  linkCode: string; path: string; htmlPath?: string; footer?: string;
  parties: Partial<Record<Role, { name: string; phone: string; signed?: Signed }>>;
  signedPath?: string; signedCount?: number; sha256?: string;
}
export const hashOf = (s: string | Buffer): string => crypto.createHash("sha256").update(s).digest("hex");
export const orgKey = (kind: "pms" | "school", id: string): string => `${kind}:${id}`;
export const docId = (kind: SignDoc["kind"], refId: string): string => `${kind}_${refId}`;

/** (Re)issues a document: earlier signatures belong to the earlier version and are dropped. */
export async function registerSignDoc(d: Omit<SignDoc, "version">): Promise<void> {
  await plotDb().doc(`${SIGN_DOCS}/${d.id}`).set({ ...d, version: crypto.randomBytes(8).toString("hex") });
}
async function mint(prefix: "p" | "s", data: Record<string, unknown>, ttl: number): Promise<string> {
  const token = prefix + crypto.randomBytes(24).toString("base64url");
  await plotDb().doc(`${SIGN_TOKENS}/${hashOf(token)}`).create({ ...data, exp: Date.now() + ttl });
  return `${SIGN_BASE}/${token}`;
}
/** Link for one party to sign one version of a document. Staff links carry the signer and are short-lived. Null when that party cannot get an OTP. */
export async function partyLink(id: string, role: Role, signer?: Signer): Promise<string | null> {
  const d = (await plotDb().doc(`${SIGN_DOCS}/${id}`).get()).data() as SignDoc | undefined;
  const party = d?.parties[role];
  if (!d || !party || !/^\+254[17]\d{8}$/.test(signer?.phone ?? party.phone)) return null;
  return mint("p", { type: "doc", docId: id, role, version: d.version, ...(signer ? { signer } : {}) }, signer ? STAFF_TTL : DOC_TTL);
}
/** Link where a signed-in staff member sets up their own signature (and, for the account owner, the stamp). */
export const setupLink = (org: string, signer: Signer, canEditStamp: boolean): Promise<string> =>
  mint("s", { type: "setup", org, signer, canEditStamp }, STAFF_TTL);

export async function saveHtml(path: string, html: string): Promise<void> {
  await admin.storage().bucket().file(path).save(html, { contentType: "text/html; charset=utf-8", resumable: false });
}
