import { getUsageForProvider } from "open-sse/services/usage.js";
import { getModelQuotaFamily } from "open-sse/config/providerModels.js";
import { resolveCodexAccountId, resolveCodexImageAccountId } from "open-sse/shared/codexAccount.js";
import { errorResponse, PROVIDER_QUOTA_HEADER } from "open-sse/utils/error.js";
import { PROVIDER_USAGE_LABELS } from "@/shared/utils/keyQuota.js";

const USAGE_TIMEOUT_MS = 5_000;
const pendingUsage = new Map();

function fetchUsage(provider, credentials, service) {
  const { connectionId, accessToken, apiKey, providerSpecificData: data = {} } = credentials;
  const accountId = provider === "codex"
    ? (service === "image" ? resolveCodexImageAccountId(credentials) : resolveCodexAccountId(data))
    : null;
  const key = JSON.stringify([provider, connectionId, accountId]);
  const pending = pendingUsage.get(key);
  if (pending && pending.accessToken === accessToken && pending.apiKey === apiKey) return pending.promise;

  const proxyOptions = {
    connectionProxyEnabled: data.connectionProxyEnabled === true,
    connectionProxyUrl: data.connectionProxyUrl || "",
    connectionNoProxy: data.connectionNoProxy || "",
    vercelRelayUrl: data.vercelRelayUrl || "",
    proxyPoolId: data.connectionProxyPoolId || null,
    strictProxy: data.strictProxy === true,
  };
  const signal = AbortSignal.timeout(USAGE_TIMEOUT_MS);
  const request = getUsageForProvider({ ...credentials, provider }, proxyOptions, { codexAccountId: accountId, signal });
  const finished = request.catch(() => null).finally(() => {
    if (pendingUsage.get(key)?.promise === promise) pendingUsage.delete(key);
  });
  // Some usage adapters have their own network timeout. Bound admission time
  // and keep sharing the probe while the adapter finishes in the background.
  const deadline = new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
  const promise = Promise.race([finished, deadline]);
  pendingUsage.set(key, { accessToken, apiKey, promise });
  return promise;
}

function copilotWindows(usage, localCreditLimit) {
  const { premium_interactions: premium, chat } = usage.quotas;
  const windows = [];
  for (const window of [premium, chat]) {
    if (!window || window.unlimited) continue;
    const creditsUsed = window === premium && usage.tokenBasedBilling ? window.creditsUsed : undefined;
    const total = Number(window.total);
    if (Number.isFinite(total) && total > 0) {
      const percent = creditsUsed !== undefined
        ? 100 * creditsUsed / total
        : window.remaining == null && window.remainingPercentage != null
          ? 100 - window.remainingPercentage
          : 100 * Number(window.used) / total;
      windows.push({ percent: window.usageKnown === false ? NaN : percent, resetAt: window.resetAt });
    }
  }
  if (usage.tokenBasedBilling && (premium?.unlimited || !(Number(premium?.total) > 0)) &&
      Number.isFinite(localCreditLimit) && localCreditLimit >= 0) {
    const percent = localCreditLimit === 0 ? 100 : 100 * premium?.creditsUsed / localCreditLimit;
    windows.push({ percent, resetAt: premium?.resetAt || chat?.resetAt });
  }
  return windows;
}

function genericWindows(quotas) {
  const windows = [];
  for (const window of Object.values(quotas)) {
    if (!window || window.unlimited || window.isCreditBalance) continue;
    const { remainingPercentage, total, used, remaining, resetAt } = window;
    let percent;
    if (window.usageKnown === false) percent = NaN;
    else if (Number.isFinite(remainingPercentage)) percent = 100 - remainingPercentage;
    else if (Number.isFinite(total) && total > 0) {
      if (Number.isFinite(used) && used >= 0) percent = 100 * used / total;
      else if (Number.isFinite(remaining) && remaining >= 0) percent = 100 * (1 - remaining / total);
    }
    if (percent !== undefined) windows.push({ percent: Math.max(0, percent), resetAt });
  }
  return windows;
}

function evaluateProviderUsage(provider, model, threshold, usage, localCreditLimit) {
  if (!usage?.quotas) return { status: 503 };

  let windows;
  if (provider === "codex") {
    const family = getModelQuotaFamily("cx", model);
    const spark = family !== "review" && String(model).toLowerCase().includes("codex-spark");
    const prefix = family === "review" ? "review_" : spark ? "spark_" : "";
    windows = ["session", "weekly"]
      .map(name => usage.quotas[prefix + name]).filter(Boolean)
      .map(window => ({ percent: window.usageKnown === false ? NaN : window.used, resetAt: window.resetAt }));
    const limitReached = family === "review" ? usage.reviewLimitReached : spark ? usage.sparkLimitReached : usage.limitReached;
    if (limitReached && !windows.some(window => window.percent >= threshold)) {
      return { status: 429 };
    }
  } else if (provider === "github") {
    windows = copilotWindows(usage, localCreditLimit);
  } else {
    windows = genericWindows(usage.quotas);
  }

  const blocked = windows.filter(window => window.percent >= threshold);
  if (blocked.length) {
    const resets = blocked.map(window => Date.parse(window.resetAt));
    const resetAtMs = resets.every(reset => reset > Date.now()) ? Math.max(...resets) : undefined;
    return { status: 429, resetAtMs };
  }
  if (!windows.length || windows.some(window => !Number.isFinite(window.percent) || window.percent < 0)) {
    return { status: 503 };
  }
  return null;
}

export async function checkProviderUsage(provider, model, threshold, credentials, service) {
  const usage = await fetchUsage(provider, credentials, service);
  return evaluateProviderUsage(provider, model, threshold, usage, credentials.providerSpecificData?.aiCreditLimit);
}

export function providerQuotaResponse(provider, denials) {
  const unavailable = denials.some(denial => denial.status === 503);
  const label = PROVIDER_USAGE_LABELS[provider] || provider;
  const reset = Math.min(...denials.map(denial => denial.resetAtMs ?? Infinity));
  const headers = { [PROVIDER_QUOTA_HEADER]: "1" };
  if (!unavailable && Number.isFinite(reset)) headers["Retry-After"] = new Date(reset).toUTCString();
  return unavailable
    ? errorResponse(503, `${label} account usage could not be verified.`, headers)
    : errorResponse(429, `${label} account usage has reached this API key's threshold.`, headers);
}
