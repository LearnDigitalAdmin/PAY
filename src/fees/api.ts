import { httpsCallable } from 'firebase/functions';
import { functions } from '../Firebase';

const call = <I, O>(name: string) => async (data?: I): Promise<O> => (await httpsCallable<I | undefined, O>(functions, name)(data)).data;

export interface Receipt { receiptNo: string; amountMinor: number; paidAt: number; link: string }
export interface Child {
  studentId: string; name: string; classCode: string; schoolId: string; schoolName: string; admissionNo: string; via: 'phone' | 'linked';
  owedMinor: number; dueByMonthEndMinor: number; creditMinor: number; paidMonthMinor: number; paidTotalMinor: number; receipts: Receipt[];
}
export interface MySchool { schoolId: string; schoolName: string; role: 'schoolAdmin' | 'teacherAdmin' }
export interface FeeMe { ok: true; phone: string | null; children: Child[]; schools: MySchool[]; totals: { owedMinor: number; dueByMonthEndMinor: number; paidMonthMinor: number; paidTotalMinor: number } }
export interface SchoolOverview {
  ok: true; role: string; schoolName: string; collecting: { costChosen: boolean; payCode: string | null; settlement: string } | null;
  totals: { students: number; owing: number; owedMinor: number; collectedTodayMinor: number; collectedMonthMinor: number; collectedTotalMinor: number };
  classes: { classCode: string; students: number; owing: number; owedMinor: number }[];
  recent: { receiptNo: string; feeMinor: number; paidAt: number; student: string }[];
}
export interface Quote { ok: true; owedMinor: number; feeMinor: number; parentExtraMinor: number; chargeMinor: number }

export const feeMe = call<undefined, FeeMe>('feeMe');
export const feeFindSchool = call<{ q: string }, { ok: true; schools: { schoolId: string; name: string }[] }>('feeFindSchool');
export const feeLinkChild = call<Record<string, string>, { ok: true; studentId: string; name: string }>('feeLinkChild');
export const feeUnlinkChild = call<{ studentId: string }, { ok: true }>('feeUnlinkChild');
export const feeQuoteChild = call<{ studentId: string; amountMinor?: number }, Quote>('feeQuoteChild');
export const feePayChild = call<{ studentId: string; amountMinor?: number; payPhone: string }, { ok: true; reference: string; displayText: string }>('feePayChild');
export const feePayStatus = call<{ reference: string }, { ok: true; status: string; receiptNo: string | null; link: string | null }>('feePayStatus');
export const feeSchoolOverview = call<{ schoolId: string }, SchoolOverview>('feeSchoolOverview');

export const kes = (minor: number): string => `KES ${(minor / 100).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
export const toMinor = (v: string): number => Math.round(Number(v.replace(/,/g, '')) * 100);
export const errText = (e: unknown): string => ((e as { message?: string })?.message ?? '').replace(/^.*?:\s*/, '') || 'Something went wrong. Please try again.';
export const e164 = (v: string): string => { const d = v.replace(/[^\d]/g, ''); return d.startsWith('254') ? `+${d}` : d.startsWith('0') ? `+254${d.slice(1)}` : `+254${d}`; };
export const local = (p: string | null): string => (p ? `0${p.replace(/^\+?254/, '')}` : '');
