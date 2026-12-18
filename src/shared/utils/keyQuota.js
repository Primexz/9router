import REGISTRY from "open-sse/providers/registry/index.js";
import { isValidMonthlyCostLimit, MONTHLY_COST_LIMIT_ERROR } from "./monthlyCostLimit.js";
import { HOUR_MS, isQuotaTimestamp } from "./quotaWindow.js";

const KEY_LIMIT_FIELDS = ["monthlyCostLimitUsd", "monthlyTokenLimit", "providerUsageLimits"];
export const KEY_QUOTA_FIELDS = [...KEY_LIMIT_FIELDS, "quotaWindowHours"];
export const PROVIDER_USAGE_OPTIONS = REGISTRY
  .filter(provider => provider.features?.usage && !provider.features.usageBalanceOnly && !provider.hidden && !provider.display?.noAuth)
  .map(provider => ({ value: provider.id, label: provider.display?.name || provider.id }))
  .sort((a, b) => a.label.localeCompare(b.label));
export const PROVIDER_USAGE_LABELS = Object.fromEntries(PROVIDER_USAGE_OPTIONS.map(({ value, label }) => [value, label]));

export function readKeyQuota(input) {
  const quota = Object.fromEntries(KEY_QUOTA_FIELDS.map(field => [
    field, Object.hasOwn(input, field) ? input[field] : null,
  ]));
  const { monthlyCostLimitUsd, monthlyTokenLimit, providerUsageLimits, quotaWindowHours } = quota;
  if (!isValidMonthlyCostLimit(monthlyCostLimitUsd)) throw new InvalidKeyQuotaError(MONTHLY_COST_LIMIT_ERROR);
  if (monthlyTokenLimit !== null && (!Number.isSafeInteger(monthlyTokenLimit) || monthlyTokenLimit < 0)) {
    throw new InvalidKeyQuotaError("Monthly token limit must be a nonnegative whole number.");
  }
  if (providerUsageLimits !== null && (
    typeof providerUsageLimits !== "object" || Array.isArray(providerUsageLimits) ||
    !Object.keys(providerUsageLimits).length || Object.entries(providerUsageLimits).some(([provider, percent]) =>
      !Object.hasOwn(PROVIDER_USAGE_LABELS, provider) || !Number.isFinite(percent) || percent < 0 || percent > 100)
  )) {
    throw new InvalidKeyQuotaError("Choose at least one provider with usage quotas and enter a percentage from 0 to 100 for each.");
  }
  if (KEY_LIMIT_FIELDS.filter(field => quota[field] !== null).length > 1) {
    throw new InvalidKeyQuotaError("Choose one key-wide limit type.");
  }
  if (quotaWindowHours !== null) {
    if (monthlyCostLimitUsd === null && monthlyTokenLimit === null) {
      throw new InvalidKeyQuotaError("Custom intervals require a USD or token limit.");
    }
    if (!Number.isSafeInteger(quotaWindowHours) || quotaWindowHours < 1 ||
        !isQuotaTimestamp(new Date(Date.now() + quotaWindowHours * HOUR_MS).toJSON())) {
      throw new InvalidKeyQuotaError("Enter a valid whole number of hours for the quota interval.");
    }
  }
  return quota;
}

export class InvalidKeyQuotaError extends Error {}
