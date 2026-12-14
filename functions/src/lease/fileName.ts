// Human, relatable PDF names for downloads: "Tenancy-Agreement-Jane-Wanjiku-A12-LSE-3F9K2A.pdf". Pure.
const part = (s: unknown, max = 30): string => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/[\s._]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, max);
export const docFileName = (...parts: unknown[]): string => (parts.map((p) => part(p)).filter(Boolean).join("-") || "Document") + ".pdf";
export const dispositionName = (name: string): string => `filename="${name.replace(/[^\x20-\x7e]/g, "").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
