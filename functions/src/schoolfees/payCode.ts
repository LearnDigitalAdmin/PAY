// MIRROR of the checking half of Register functions/src/fees/payCode.ts. Keep the alphabet and check in sync.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUWXYZ"; // 31 characters
const BODY_LEN = 5;
const checkChar = (body: string): string => {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum += (i + 1) * ALPHABET.indexOf(body[i]);
  return ALPHABET[sum % ALPHABET.length];
};
export type PayCodeCheck = { ok: true; code: string } | { ok: false; reason: "empty" | "format" | "checksum" };
export function checkPayCode(raw: unknown): PayCodeCheck {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, reason: "empty" };
  let s = raw.toUpperCase().replace(/[\s\-_.]/g, "");
  if (s.startsWith("SY") && s.length === BODY_LEN + 3) s = s.slice(2);
  if (s.length !== BODY_LEN + 1 || [...s].some((c) => !ALPHABET.includes(c))) return { ok: false, reason: "format" };
  return checkChar(s.slice(0, BODY_LEN)) === s[BODY_LEN] ? { ok: true, code: s } : { ok: false, reason: "checksum" };
}
export { ALPHABET };
