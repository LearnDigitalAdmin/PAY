/**
 * The MyRegister (Shule Yangu) Firestore, where school fee data lives. PAY already reaches it through `myregisterDb()` in
 * index.ts. That function owns the one-time `settings()` call on the shared instance, so this module never initialises the
 * database itself: index.ts registers its accessor at load time and we call it lazily. (Initialising here first would make
 * index.ts's own `settings()` call throw.)
 */
import type * as admin from "firebase-admin";

type Getter = () => admin.firestore.Firestore;
let getter: Getter | null = null;

export function registerFeeDb(g: Getter): void { getter = g; }
export function setSchoolFeeDbForTests(g: Getter | null): void { getter = g; }

export function feeDb(): admin.firestore.Firestore {
  if (!getter) throw new Error("School fee database accessor is not registered");
  return getter();
}

export const FEE_COL = {
  schoolCodes: "schoolCodes", schools: "schools", settings: "schoolFeeSettings", settlement: "schoolSettlement",
  accounts: "studentAccounts", structures: "feeStructures", payments: "feePayments", receipts: "feeReceipts", notifications: "feeNotifications",
  attempts: "fee_confirm_attempts", flags: "fee_flags", students: "students", config: "platform_config", deskRequests: "desk_requests",
} as const;
