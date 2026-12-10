import { isValidMonthlyCostLimit, MONTHLY_COST_LIMIT_ERROR } from "./monthlyCostLimit.js";

export const KEY_QUOTA_FIELDS = ["monthlyCostLimitUsd", "monthlyTokenLimit", "providerUsageLimits"];
export const PROVIDER_USAGE_LABELS = { codex: "Codex", github: "GitHub Copilot" };

export function readKeyQuota(input) {
  const quota = Object.fromEntries(KEY_QUOTA_FIELDS.map(field => [
    field, Object.hasOwn(input, field) ? input[field] : null,
  ]));
  const { monthlyCostLimitUsd, monthlyTokenLimit, providerUsageLimits } = quota;
  if (!isValidMonthlyCostLimit(monthlyCostLimitUsd)) throw new InvalidKeyQuotaError(MONTHLY_COST_LIMIT_ERROR);
  if (monthlyTokenLimit !== null && (!Number.isSafeInteger(monthlyTokenLimit) || monthlyTokenLimit < 0)) {
    throw new InvalidKeyQuotaError("Monthly token limit must be a nonnegative whole number.");
  }
  if (providerUsageLimits !== null && (
    typeof providerUsageLimits !== "object" || Array.isArray(providerUsageLimits) ||
    !Object.keys(providerUsageLimits).length || Object.entries(providerUsageLimits).some(([provider, percent]) =>
      !Object.hasOwn(PROVIDER_USAGE_LABELS, provider) || !Number.isFinite(percent) || percent < 0 || percent > 100)
  )) {
    throw new InvalidKeyQuotaError("Enter a percentage from 0 to 100 for Codex or GitHub Copilot.");
  }
  if (KEY_QUOTA_FIELDS.filter(field => quota[field] !== null).length > 1) {
    throw new InvalidKeyQuotaError("Choose one key-wide limit type.");
  }
  return quota;
}

export class InvalidKeyQuotaError extends Error {}
