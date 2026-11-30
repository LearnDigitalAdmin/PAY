// CONTRACT v1.0.0 section 2 — copied VERBATIM from MULTIUSER_CONTRACT.md. Do not edit; raise changes with the master.
export const CONTRACT_VERSION = '1.0.0';
export const HO_OFFICE_ID = 'HO';

export type AccountType = 'landlord' | 'agency';
export type PmsRole = 'owner' | 'manager' | 'caretaker' | 'office_admin' | 'agent' | 'accountant';
export type MemberCollection = 'pms_staff' | 'pms_officers' | 'pms_agents';
export const ROLE_COLLECTION: Record<PmsRole, MemberCollection | null> = {
  owner: null,
  manager: 'pms_staff', caretaker: 'pms_staff', accountant: 'pms_staff',
  office_admin: 'pms_officers',
  agent: 'pms_agents',
};
export type MemberStatus = 'invited' | 'active' | 'suspended' | 'removed';
export type ScopeMode = 'account' | 'office' | 'assigned';
export type PlanId = 'free' | 'low' | 'business' | 'solo' | 'pro' | 'enterprise' | 'custom';

export interface ActorRef {
  uid: string;                                  // Firebase uid (National ID convention)
  role: PmsRole | 'desk' | 'system' | 'paystack';
  officeId: string;                             // HO_OFFICE_ID for account-level actors
  deviceId?: string;
}

/** Fields stamped on EVERY synced business doc (properties, units, tenants, invoices, payments, expenses, incomes, transcripts). */
export interface Stamped {
  officeId: string;                             // 'HO' when the account has no offices
  assignedAgentUids: string[];                  // [] = not assigned to any agent. Denormalised onto children (see section 6).
  createdBy: ActorRef;
  updatedBy: ActorRef;
  rev: number;                                  // +1 on every write by the writer; informational (conflicts use section 8)
  updatedAt: string;                            // ISO
}

export interface PmsMember {                    // docs in pms_staff / pms_officers / pms_agents, id = member uid
  uid: string;
  rootId: string;
  role: Exclude<PmsRole, 'owner'>;
  officeId: string;                             // 'HO' for manager|caretaker|accountant; real office for office_admin|agent
  scope: ScopeMode;                             // agents: 'office' | 'assigned'; office_admin: 'office'; others: 'account'
  status: MemberStatus;
  name: string; phone: string; email: string; nationalId: string;
  linkedExistingUser: boolean;                  // true when a pre-existing Samuhia user was linked
  invitedBy: ActorRef;
  permVer: number;                              // bump to force claim refresh + token revoke
  createdAt: string; updatedAt: string;
  removedAt?: string;
}

export interface StaffPay {                     // users/{rootId}/staffPay/{memberUid}; private (section 5)
  memberUid: string; officeId: string;
  amount: number;                               // KES, monthly gross
  payDay: number;                               // 1..28
  costCentre: 'office' | 'ho';                  // where the salary is booked in accounting
  startDate: string; endDate?: string;
  updatedAt: string;
}

export interface Office {
  id: string;                                   // slug, never 'HO'; immutable
  name: string;
  code: string;                                 // 2-4 uppercase letters, used in invoice numbers
  adminUid: string;                             // REQUIRED (an office cannot exist without an admin)
  status: 'active' | 'suspended' | 'closed';
  paystackMode: 'ho' | 'own';                   // 'ho' = settles to HO subaccount (default); 'own' = office has its own
  paymentInfo?: { accountId: string; businessName: string; settlementBank: string; accountLast4: string }; // only when 'own'
  smsTokenPolicy: 'shared' | { monthlyCap: number };
  createdAt: string; createdBy: ActorRef;
}

export interface PmsClaims {                    // Firebase custom claims
  role: 'landlord' | 'member';                  // 'landlord' EXACTLY as today for the owner
  agentId: string;                              // = rootId (legacy name)
  pmsRole: PmsRole;
  officeId: string;
  scope: ScopeMode;
  permVer: number;
}

// ---- Money ----
export type PaymentStatus = 'applied' | 'pending_approval' | 'held' | 'reversed';
export type PaymentSource = 'paystack' | 'manual' | 'desk' | 'import';

export interface PaymentDoc extends Stamped {   // users/{rootId}/invoices/{invoiceId}/payments/{uid}
  uid: string;                                  // uuid v4, cross-device key
  invoiceId: number; invoiceKey: string;        // invoiceKey = `${propertyId}:${tenantId}:${billingMonth}`
  propertyId: number; tenantId: number;
  amount: number;                               // KES, 2dp
  paymentDate: string;                          // YYYY-MM-DD
  method: string;                               // 'mpesa'|'cash'|'bank'|'paystack'|...
  reference?: string;                           // Paystack reference or M-Pesa code
  source: PaymentSource;
  status: PaymentStatus;
  fp: string;                                   // exact fingerprint (section 8)
  nfp: string;                                  // near fingerprint (section 8)
  notes?: string;
  reversalOf?: string;                          // uid of reversed payment
}

export type ConflictKind = 'payment_amount' | 'invoice_amount' | 'overpay' | 'paystack_vs_manual';
export interface Contender {
  actor: ActorRef; at: string; source: PaymentSource | 'invoice';
  amount: number; paymentDate?: string; method?: string; reference?: string;
  payload: Record<string, unknown>;             // the full doc the actor tried to write
}
export interface SyncConflict {                 // users/{rootId}/syncConflicts/{id}
  id: string; kind: ConflictKind;
  invoiceKey: string; propertyId: number; officeId: string;
  first: Contender;                             // already applied (first come, first served)
  second: Contender;                            // held
  status: 'open' | 'resolved';
  createdAt: string;
  nag: { count: number; lastAt: string | null; level: 0 | 1 | 2; escalatedAt: string | null };
  resolution?: {
    kind: 'keep_first' | 'accept_second' | 'modify' | 'keep_both';
    amount?: number;                            // required for 'modify'
    note: string;                               // required, min 5 chars
    by: ActorRef; at: string;
  };
}

export interface AuditEntry {                   // users/{rootId}/audit/{id}; append-only
  id: string; at: string; actor: ActorRef; officeId: string;
  action: string;                               // e.g. 'tenant.delete', 'payment.record', 'member.add'
  entity: { kind: string; id: string };
  summary: string;                              // human readable, <= 200 chars
  before?: unknown; after?: unknown;
}

export interface MoveOutRequest {               // users/{rootId}/moveOutRequests/{id}
  id: string; tenantId: number; propertyId: number; officeId: string;
  requestedBy: ActorRef; requestedAt: string; moveOutDate: string; reason?: string;
  status: 'pending' | 'confirmed' | 'rejected';
  decidedBy?: ActorRef; decidedAt?: string;
}

export interface NotificationDoc {              // users/{rootId}/notifications/{id}
  id: string; toUid: string; kind: 'conflict' | 'conflict_escalated' | 'move_out' | 'pending_payment' | 'salary' | 'general';
  title: string; body: string; link?: string;   // in-app route, e.g. '/logs?conflict=abc'
  createdAt: string; readAt?: string; persistent: boolean; // persistent = cannot be dismissed, only resolved at source
}

export interface Rollup {                       // users/{rootId}/rollups/{yyyy-mm}/{offices|agents}/{id}; written ONLY by jobPmsRollup
  period: string; subjectKind: 'office' | 'agent'; subjectId: string; officeId?: string; /* contract 16.4 */
  properties: number; units: number; occupiedUnits: number; tenants: number;
  invoiced: number; collected: number; arrears: number; arrearsAgeing: { d0_30: number; d31_60: number; d61_90: number; d90p: number };
  collectionRate: number;                       // collected / invoiced, 0..1
  commissionNet: number; collectionCost: number; salaryCost: number; expenses: number; profit: number;
  openConflicts: number; generatedAt: string;
}
