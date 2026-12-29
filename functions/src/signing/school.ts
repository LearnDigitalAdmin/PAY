// School documents. The stamp and the admin's signature print when the admin opted in; the Bursar line carries the
// signature of the one bursar the admin allowed to sign, for as long as they stay approved.
import { plotDb } from "../mychama/config";
import { feeDb } from "../schoolfees/db";
import { PROFILES, STAMPS, orgKey } from "./store";

export async function decorateSchoolDoc(html: string, schoolId: string): Promise<string> {
  const org = orgKey("school", schoolId); const db = plotDb();
  const signature = async (uid: string): Promise<string | undefined> => (await db.doc(`${PROFILES}/${org}__${uid}`).get()).data()?.png;
  const img = (b: string, h: number) => `<img src="data:image/png;base64,${b}" style="height:${h}px;max-width:100%;display:block;margin:auto"/>`;
  const line = (out: string, label: string, png?: string) => (png ? out.replace(`<div>${label}</div>`, () => `<div>${img(png, 40)}${label}</div>`) : out);
  let out = html;
  const stamp = (await db.doc(`${STAMPS}/${org}`).get()).data();
  if (stamp?.applyUid) {
    out = out.replace('<div class="stamp">Official stamp</div>', () => `<div>${img(stamp.png, 90)}</div>`);
    out = line(out, "Head Teacher / Principal", await signature(stamp.applyUid));
  }
  const staff = (await feeDb().doc(`schoolStaff/${schoolId}`).get()).data();
  if (staff?.signerUid && (staff.bursarUids ?? []).includes(staff.signerUid)) out = line(out, "Bursar", await signature(staff.signerUid));
  return out;
}
