/** HMAC authentication for the school-fee API. Fails CLOSED: with no key configured every request is refused. */
import * as crypto from "crypto";
import { bundleSecret } from "../secretsBundle";

export const SCHOOLFEE_API_KEY = bundleSecret("SCHOOLFEE_API_KEY");
export const MAX_AGE_MS = 5 * 60_000;

export const sign = (key: string, ts: number, rawBody: string): string =>
  crypto.createHmac("sha256", key).update(`${ts}.${rawBody}`).digest("hex");

export function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export type AuthResult = { ok: true } | { ok: false; status: number; why: string };

export function verifyRequest(key: string, tsHeader: unknown, sigHeader: unknown, rawBody: string, now = Date.now()): AuthResult {
  if (!key) return { ok: false, status: 503, why: "not_configured" };
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || typeof sigHeader !== "string") return { ok: false, status: 401, why: "headers" };
  if (Math.abs(now - ts) > MAX_AGE_MS) return { ok: false, status: 401, why: "timestamp" };
  return safeEq(sigHeader, sign(key, ts, rawBody)) ? { ok: true } : { ok: false, status: 401, why: "signature" };
}

/** Challenge tokens: what `resolve` hands back and `pay` must present. Signed, short-lived, bound to one school and student. */
export interface Challenge { v: 1; sc: string; st: string; ph: string; exp: number }
const b64 = (s: string): string => Buffer.from(s).toString("base64url");
export function makeChallenge(key: string, c: Challenge): string {
  const p = b64(JSON.stringify(c));
  return `${p}.${crypto.createHmac("sha256", key).update(`chal|${p}`).digest("hex")}`;
}
export function readChallenge(key: string, token: unknown, now = Date.now()): Challenge | null {
  if (!key || typeof token !== "string") return null;
  const [p, sig] = token.split(".");
  if (!p || !sig || !safeEq(sig, crypto.createHmac("sha256", key).update(`chal|${p}`).digest("hex"))) return null;
  try {
    const c = JSON.parse(Buffer.from(p, "base64url").toString()) as Challenge;
    return c.v === 1 && c.exp > now && c.sc && c.st ? c : null;
  } catch { return null; }
}

/** Bot login sessions. Staff (teacher/admin) actions last 12 hours; parent actions last 30 days. Always bound to one phone number. */
export interface Session { v: 1; ph: string; se: number; pe: number }
export const STAFF_TTL_MS = 12 * 3_600_000;
export const PARENT_TTL_MS = 30 * 86_400_000;
export function makeSession(key: string, ph: string, now = Date.now()): string {
  const p = b64(JSON.stringify({ v: 1, ph, se: now + STAFF_TTL_MS, pe: now + PARENT_TTL_MS } satisfies Session));
  return `${p}.${crypto.createHmac("sha256", key).update(`sess|${p}`).digest("hex")}`;
}
export function readSession(key: string, token: unknown, phone: string, now = Date.now()): Session | null {
  if (!key || typeof token !== "string") return null;
  const [p, sig] = token.split(".");
  if (!p || !sig || !safeEq(sig, crypto.createHmac("sha256", key).update(`sess|${p}`).digest("hex"))) return null;
  try {
    const s = JSON.parse(Buffer.from(p, "base64url").toString()) as Session;
    return s.v === 1 && s.ph === phone && s.pe > now ? s : null;
  } catch { return null; }
}
