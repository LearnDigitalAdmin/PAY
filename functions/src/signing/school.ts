// School documents: the admin who saved the stamp may opt to have their signature and the stamp printed on fee structures.
import { plotDb } from "../mychama/config";
import { PROFILES, STAMPS, orgKey } from "./store";

export async function decorateSchoolDoc(html: string, schoolId: string): Promise<string> {
  const org = orgKey("school", schoolId); const db = plotDb();
  const stamp = (await db.doc(`${STAMPS}/${org}`).get()).data();
  if (!stamp?.applyUid) return html;
  const sig = (await db.doc(`${PROFILES}/${org}__${stamp.applyUid}`).get()).data()?.png;
  const img = (b: string, h: number) => `<img src="data:image/png;base64,${b}" style="height:${h}px;max-width:100%;display:block;margin:auto"/>`;
  let out = html.replace('<div class="stamp">Official stamp</div>', () => `<div>${img(stamp.png, 90)}</div>`);
  if (sig) out = out.replace("<div>Head Teacher / Principal</div>", () => `<div>${img(sig, 40)}Head Teacher / Principal</div>`);
  return out;
}
