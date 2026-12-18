export const MONTHLY_COST_LIMIT_ERROR = "Monthly API Cost limit must be a nonnegative number or null.";

export function isValidMonthlyCostLimit(value) {
  return value === null || (Number.isFinite(value) && value >= 0);
}
