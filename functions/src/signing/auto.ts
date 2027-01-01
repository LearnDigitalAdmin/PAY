// Applies the organisation's saved signature and/or stamp to OUR side (role "agency") when a document is issued.
// The tenant or landlord is never signed for: they sign with their own SMS code.
//   signature: the issuing person's own; else the account owner's, if the issuer may use the stamp (not an agent).
//   stamp:     the account's stamp, if the issuer may use it.
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { plotDb } from "../mychama/config";
import type { Actor } from "../pmsMultiUser/authz";
import { composeHtml, composePdf, readSlots } from "./render";
import { EVENTS, PROFILES, SIGN_DOCS, STAMPS, hashOf, type SignDoc } from "./store";

const TARGETS = { lease: "pmsLeases", landlord: "pmsLandlords", invoice: "pmsLandlordInvoices" } as const;

/** Never throws: a document must still issue if signing it fails. `signed` = a signature (not only a stamp) is on it. */
export async function autoSign(id: string, a: Actor, render = true): Promise<{ signed: boolean; bytes: Buffer | null }> {
  const none = { signed: false, bytes: null };
  try {
    const db = plotDb(), ref = db.doc(`${SIGN_DOCS}/${id}`);
    const doc = (await ref.get()).data() as SignDoc | undefined;
    const party = doc?.parties.agency;
    if (!doc || !party) return none;
    const org = `pms:${doc.rootId}`, mayStamp = a.role !== "agent", cur = party.signed;
    const profile = async (uid: string) => (await db.doc(`${PROFILES}/${org}__${uid}`).get()).data()?.png as string | undefined;
    const own = await profile(a.uid);
    const png = cur?.png || own || (mayStamp ? await profile(doc.rootId) : undefined) || "";
    const stamp = cur?.stamp || (mayStamp ? ((await db.doc(`${STAMPS}/${org}`).get()).data()?.png as string | undefined) : undefined);
    if ((!png && !stamp) || (png === (cur?.png ?? "") && stamp === cur?.stamp)) return { signed: !!cur?.png, bytes: null };
    const name = String((own && a.member?.name) || a.root.name || a.root.businessName || party.name);
    party.signed = { name, idNo: "", png, ...(stamp ? { stamp } : {}), at: new Date().toISOString(), ip: "", ua: "auto", phone: "" };
    await ref.update({ "parties.agency.signed": party.signed });
    await db.doc(`${EVENTS}/${crypto.randomUUID()}`).set({ action: "auto-signed", docId: id, version: doc.version, role: "agency", uid: a.uid, name, signature: !!png, stamped: !!stamp, at: party.signed.at });
    if (png) await db.doc(`${TARGETS[doc.kind]}/${doc.refId}`).update({ "signing.agency": party.signed.at }).catch(() => undefined);
    if (!render) return { signed: !!png, bytes: null };

    const bucket = admin.storage().bucket();
    const source = (await bucket.file(doc.htmlPath ?? doc.path).download())[0];
    if (!doc.htmlPath) {
      const { PDFDocument } = await import("pdf-lib");
      if (!readSlots((await PDFDocument.load(source)).getKeywords()).length) return none;
    }
    const bytes = doc.htmlPath ? await composeHtml(source.toString(), doc) : await composePdf(source, doc);
    const signers = Object.values(doc.parties).filter((p) => p?.signed?.png).length;
    const signedPath = doc.path.replace(/\.pdf$/, `.signed-${doc.version}-auto.pdf`);
    await bucket.file(signedPath).save(bytes, { contentType: "application/pdf", resumable: false });
    await ref.update({ signedPath, signedCount: signers, sha256: hashOf(bytes) });
    await db.doc(`leaseLinks/${doc.linkCode}`).set({ signedPath, signedState: signers === Object.keys(doc.parties).length ? "SIGNED" : "PARTLY-SIGNED" }, { merge: true });
    return { signed: !!png, bytes };
  } catch (e) {
    console.error("autoSign", id, (e as Error).message);
    return none;
  }
}
