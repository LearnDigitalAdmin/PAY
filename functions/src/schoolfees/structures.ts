/** Fee structures can be saved for a whole level ("Grade 6", every stream) or for one stream ("Grade 6B"). The stream's own wins. */
import type * as admin from "firebase-admin";
import { FEE_COL, feeDb } from "./db";
import { classesOfLevel, levelOf } from "./levels";

export interface ClassStructure { classes: string[]; levels: string[] }
export type StructureSnap = admin.firestore.QueryDocumentSnapshot;
export interface StructureData { schoolId: string; termKey: string; classCode: string; items: { name: string; amountMinor: number }[]; dueAt: number; updatedAt?: number; publishedAt?: number | null; linkCode?: string; linkVer?: number | null }

export async function classStructureOf(schoolId: string): Promise<ClassStructure> {
  const d = (await feeDb().doc(`classStructures/${schoolId}`).get()).data() as Partial<ClassStructure> | undefined;
  return { classes: d?.classes ?? [], levels: d?.levels ?? [] };
}

/** One structure per term for a class: its own if it has one, otherwise its level's. Newest term first. */
export async function structuresForClass(schoolId: string, classCode: string, cs?: ClassStructure, publishedOnly = false): Promise<StructureSnap[]> {
  const s = cs ?? await classStructureOf(schoolId);
  const lv = levelOf(classCode, s.levels);
  const wanted = [classCode, ...(lv && lv !== classCode ? [lv] : [])];
  const docs = (await feeDb().collection(FEE_COL.structures).where("schoolId", "==", schoolId).where("classCode", "in", wanted).limit(40).get()).docs;
  const byTerm = new Map<string, StructureSnap>();
  for (const d of docs) {
    const x = d.data() as StructureData;
    if (publishedOnly && !x.publishedAt) continue;
    const cur = byTerm.get(x.termKey);
    if (!cur || x.classCode === classCode) byTerm.set(x.termKey, d);
  }
  return [...byTerm.values()].sort((a, b) => ((a.data() as StructureData).termKey < (b.data() as StructureData).termKey ? 1 : -1));
}

/** The classes a structure saved for `classCode` actually serves (a level covers its streams, except streams with their own structure). */
export async function rosterClasses(schoolId: string, classCode: string, termKey: string, cs?: ClassStructure): Promise<string[]> {
  const s = cs ?? await classStructureOf(schoolId);
  if (!s.levels.includes(classCode)) return [classCode];
  const own = new Set((await feeDb().collection(FEE_COL.structures).where("schoolId", "==", schoolId).where("termKey", "==", termKey).get()).docs.map((d) => (d.data() as StructureData).classCode));
  return classesOfLevel(classCode, s.classes, s.levels).filter((c) => c === classCode || !own.has(c));
}
