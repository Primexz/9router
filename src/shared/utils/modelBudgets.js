import { KEY_ACCESS_MAX_ENTRIES, KEY_ACCESS_MAX_ENTRY_LENGTH } from "@/shared/constants/keyAccess.js";

export function modelBudgetId(provider, model) {
  return `${provider}/${model}`.toLowerCase();
}

export function validateModelBudgets(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Model budgets must be an object.";
  const entries = Object.entries(value);
  if (entries.length > KEY_ACCESS_MAX_ENTRIES) return `At most ${KEY_ACCESS_MAX_ENTRIES} model budgets can be set.`;
  for (const [name, usd] of entries) {
    if (!name.trim() || name.length > KEY_ACCESS_MAX_ENTRY_LENGTH || !Number.isFinite(usd) || usd < 0) {
      return "Each model budget needs a model ID and a nonnegative monthly USD amount.";
    }
  }
  return null;
}
