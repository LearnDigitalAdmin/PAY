/**
 * Cron / slot engine for the scheduler hub. Pure functions only (no Firebase imports) so it is fully unit-testable.
 *
 * A "slot" is the instant a job is meant to run (epoch ms, always on a whole minute). The hub asks one question per job:
 * "what is the latest slot at or before now?" and runs the job when that slot is newer than the last one it handled.
 *
 * Cron: five fields (minute hour day-of-month month day-of-week). Supported: `*`, `N`, `A-B`, `A-B/S`, `* /S` (written
 * without the space), comma lists. Day-of-week is 0-7 (0 and 7 are Sunday). Standard cron day rule: when BOTH day-of-month
 * and day-of-week are restricted a day matches if EITHER matches.
 *
 * Time zones: fixed offsets only (UTC, Africa/Nairobi). Kenya has no daylight saving, so no tz database is needed and
 * there is no DST edge case to get wrong. Adding a zone with DST here would be a bug: extend deliberately.
 */

export type TimeZoneId = "UTC" | "Africa/Nairobi";
export const TZ_OFFSET_MIN: Record<TimeZoneId, number> = { UTC: 0, "Africa/Nairobi": 180 };

export type Cadence =
  /** Every `minutes` minutes, slots aligned to the UTC epoch, shifted by `offsetMinutes` (spreads load between jobs). */
  | { kind: "every"; minutes: number; offsetMinutes: number }
  /** A cron expression evaluated in `tz`. */
  | { kind: "cron"; expr: string; tz: TimeZoneId };

interface Field { star: boolean; values: Set<number> }
export interface ParsedCron { minute: Field; hour: Field; dom: Field; month: Field; dow: Field }

const MINUTE_MS = 60_000;

function parseField(src: string, min: number, max: number, name: string, sevenIsZero = false): Field {
  const values = new Set<number>();
  for (const part of src.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron ${name}: cannot parse "${src}"`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!(step >= 1)) throw new Error(`cron ${name}: step must be >= 1 in "${src}"`);
    let lo: number;
    let hi: number;
    if (m[1] === "*") { lo = min; hi = max; }
    else if (m[1].includes("-")) { [lo, hi] = m[1].split("-").map(Number); }
    else { lo = Number(m[1]); hi = m[2] === undefined ? lo : max; }
    if (!(lo >= min && hi <= max && lo <= hi)) throw new Error(`cron ${name}: "${src}" is outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) values.add(sevenIsZero && v === 7 ? 0 : v);
  }
  return { star: src.startsWith("*"), values };
}

export function parseCron(expr: string): ParsedCron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron "${expr}" must have 5 fields`);
  return {
    minute: parseField(f[0], 0, 59, "minute"),
    hour: parseField(f[1], 0, 23, "hour"),
    dom: parseField(f[2], 1, 31, "day-of-month"),
    month: parseField(f[3], 1, 12, "month"),
    dow: parseField(f[4], 0, 7, "day-of-week", true),
  };
}

/** Does the cron fire at this instant (`utcMs`, a whole minute) when read in the given zone? */
export function cronMatches(c: ParsedCron, utcMs: number, tz: TimeZoneId): boolean {
  const d = new Date(utcMs + TZ_OFFSET_MIN[tz] * MINUTE_MS);   // shifted: read it with the UTC getters
  if (!c.minute.values.has(d.getUTCMinutes()) || !c.hour.values.has(d.getUTCHours())) return false;
  if (!c.month.values.has(d.getUTCMonth() + 1)) return false;
  const domOk = c.dom.values.has(d.getUTCDate());
  const dowOk = c.dow.values.has(d.getUTCDay());
  if (c.dom.star && c.dow.star) return true;
  if (c.dom.star) return dowOk;
  if (c.dow.star) return domOk;
  return domOk || dowOk;
}

const parsed = new Map<string, ParsedCron>();
function cached(expr: string): ParsedCron {
  let p = parsed.get(expr);
  if (!p) { p = parseCron(expr); parsed.set(expr, p); }
  return p;
}

/** Throws if the cadence is malformed. Used by the registry test so a typo can never reach production. */
export function validateCadence(c: Cadence): void {
  if (c.kind === "every") {
    if (!Number.isInteger(c.minutes) || c.minutes < 5) throw new Error(`every ${c.minutes} minutes: the hub ticks every 5 minutes, so the interval must be a whole number >= 5`);
    if (c.minutes % 5 !== 0) throw new Error(`every ${c.minutes} minutes must be a multiple of 5`);
    if (!Number.isInteger(c.offsetMinutes) || c.offsetMinutes < 0 || c.offsetMinutes >= c.minutes || c.offsetMinutes % 5 !== 0) {
      throw new Error(`offset ${c.offsetMinutes} must be a multiple of 5 within [0, ${c.minutes})`);
    }
    return;
  }
  if (!(c.tz in TZ_OFFSET_MIN)) throw new Error(`unsupported time zone ${String(c.tz)}`);
  const p = parseCron(c.expr);
  for (const m of p.minute.values) if (m % 5 !== 0) throw new Error(`cron "${c.expr}": minute ${m} is not a multiple of 5, the hub could not hit it exactly`);
}

/**
 * The latest slot at or before `nowMs`, or null when none falls inside the catch-up window.
 * `catchUpMinutes` only applies to cron cadences (an interval cadence always has a slot within the last interval).
 */
export function latestSlot(c: Cadence, nowMs: number, catchUpMinutes: number): number | null {
  if (c.kind === "every") {
    const n = c.minutes * MINUTE_MS;
    const off = c.offsetMinutes * MINUTE_MS;
    return Math.floor((nowMs - off) / n) * n + off;
  }
  const p = cached(c.expr);
  const start = Math.floor(nowMs / MINUTE_MS);
  for (let i = 0; i <= catchUpMinutes; i++) {
    const t = (start - i) * MINUTE_MS;
    if (cronMatches(p, t, c.tz)) return t;
  }
  return null;
}
