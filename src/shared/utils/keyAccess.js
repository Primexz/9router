// Per-API-key access control: pure helpers (no DB, no
// request objects), shared by the DB repo, the API routes and the engine.
import {
  KEY_ACCESS_MAX_ENTRIES,
  KEY_ACCESS_MAX_ENTRY_LENGTH,
  KEY_ACCESS_UNRESTRICTED,
} from "@/shared/constants/keyAccess.js";

/**
 * Normalize an allow list: keep strings only, trim, drop empties, de-duplicate
 * case-insensitively (the first spelling wins). Order is preserved.
 */
export function normalizeAllowList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const entry = item.trim();
    if (!entry) continue;
    const k = entry.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(entry);
  }
  return out;
}

// A restricted row has exactly one list. NULL block identifies legacy allowlists.
// Unreadable blocklists deny everything, including when a block entry is corrupt.
export function keyAccessFromColumns(restrictedCol, allowCol, blockCol) {
  const denyAll = { restricted: true, allow: [] };
  if (restrictedCol == null || restrictedCol === 0 || restrictedCol === false) {
    return blockCol == null ? { restricted: false, allow: [] } : denyAll;
  }
  if (restrictedCol !== 1 && restrictedCol !== true) return denyAll;
  try {
    if (blockCol == null) return { restricted: true, allow: normalizeAllowList(JSON.parse(allowCol)) };
    if (allowCol != null) return denyAll;
    const checked = validateKeyAccessInput({ restricted: true, block: JSON.parse(blockCol) });
    return checked.ok ? checked.value : denyAll;
  } catch {
    return denyAll;
  }
}

export function keyAccessToColumns(access = KEY_ACCESS_UNRESTRICTED) {
  if (access.restricted && access.block) {
    return { accessRestricted: 1, accessAllow: null, accessBlock: JSON.stringify(access.block) };
  }
  return {
    accessRestricted: access.restricted ? 1 : 0,
    accessAllow: JSON.stringify(access.restricted ? normalizeAllowList(access.allow) : []),
    accessBlock: null,
  };
}

export function validateKeyAccessInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "access must be an object" };
  }
  const extra = Object.keys(input).filter((k) => !["restricted", "allow", "block"].includes(k));
  if (extra.length) return { ok: false, error: `access: unexpected field(s) ${extra.join(", ")}` };
  if (typeof input.restricted !== "boolean") {
    return { ok: false, error: "access.restricted must be a boolean" };
  }
  if ("allow" in input && "block" in input) {
    return { ok: false, error: "Choose either access.allow or access.block" };
  }
  const field = "block" in input ? "block" : "allow";
  if (field === "block" && !input.restricted) {
    return { ok: false, error: "access.block requires restricted access" };
  }
  const entries = field in input ? input[field] : [];
  if (!Array.isArray(entries) || entries.some((e) => typeof e !== "string")) {
    return { ok: false, error: `access.${field} must be an array of strings` };
  }
  if (entries.length > KEY_ACCESS_MAX_ENTRIES) {
    return { ok: false, error: `access.${field} has more than ${KEY_ACCESS_MAX_ENTRIES} entries` };
  }
  if (entries.some((e) => e.trim().length > KEY_ACCESS_MAX_ENTRY_LENGTH)) {
    return { ok: false, error: `access.${field} entries must be at most ${KEY_ACCESS_MAX_ENTRY_LENGTH} characters` };
  }
  return { ok: true, value: { restricted: input.restricted, [field]: normalizeAllowList(entries) } };
}
