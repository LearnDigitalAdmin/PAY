// Credit screening constants. The SERVER decides every price and threshold; clients only display what they are told.
export const PRICE_SCREENING_KES = 100;        // landlord / agent screening of a tenant ID
export const PRICE_TENANT_REPORT_KES = 200;    // the tenant's own credit report
/** Below this data-health score a landlord is told "not enough data" and is not charged. */
export const MIN_HEALTH_SCREENING = 30;
/** A tenant's own report is signed for lenders to rely on, so it needs healthy data. */
export const MIN_HEALTH_TENANT = 50;
export const REPORT_VALID_DAYS = 30;
export const TENANT_REUSE_MS = 24 * 3_600_000;  // a tenant who already bought a report today gets the same one back, free
export const ORDER_TTL_MS = 2 * 3_600_000;
export const PAY_RETRY_MS = 60_000;
export const MAX_MANUAL_ROWS = 24;
export const SCREEN_ROLES = ["owner", "manager", "office_admin"] as const;   // the "crucial members"; every plan
export const ID_MIN = 5, ID_MAX = 15;

export const LOOKUPS_PER_HOUR = 30;             // per landlord account
export const PUBLIC_STARTS_PER_HOUR_PER_IP = 8;
export const STARTS_PER_DAY_PER_ID = 6;
export const SIGNED_URL_TTL_MS = 15 * 60_000;
/** A signed-in caller (a cafe operator, a tenant in the PAY app) is limited per account, not per IP: a cafe's customers share one address. */
export const SIGNED_IN_STARTS_PER_HOUR = 20;
/** Unpaid orders are deleted by a Firestore TTL policy on `ttlAt` after this long. Paid orders never carry `ttlAt`. */
export const UNPAID_ORDER_TTL_MS = 7 * 86_400_000;
/** Paystack is asked at most this often per order; the webhook normally settles first. */
export const VERIFY_EVERY_MS = 8_000;
/** If the generator has not finished this long after payment, a status poll nudges it once per interval. */
export const NUDGE_AFTER_MS = 45_000;
