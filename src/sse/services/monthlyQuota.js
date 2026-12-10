import { modelBudgetExceeded } from "./modelBudgets.js";
import { randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";
import { getMonthlyKeyUsage, getMonthlyTokenUsage, getQuotaWindowUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { errorResponse } from "open-sse/utils/error.js";

const LEASE_MS = 60_000;

export async function checkMonthlyKeyQuota(ctx) {
  const { apiKey, monthlyCostLimitUsd, monthlyTokenLimit, quotaWindowHours, quotaWindowStartedAt } = ctx ?? {};
  const usingTokens = monthlyTokenLimit != null;
  const limit = usingTokens ? monthlyTokenLimit : monthlyCostLimitUsd;
  if (limit == null) return null;
  let usage = {};
  if (apiKey) {
    if (quotaWindowHours == null) usage = await (usingTokens ? getMonthlyTokenUsage(apiKey) : getMonthlyKeyUsage(apiKey));
    else if (quotaWindowStartedAt) usage = await getQuotaWindowUsage(apiKey, quotaWindowHours, quotaWindowStartedAt);
  }
  const used = usingTokens ? usage.usedTokens : usage.spentUsd;
  if ((used ?? 0) < limit) return null;
  const label = usingTokens
    ? (quotaWindowHours == null ? "Monthly token limit" : "Token limit")
    : (quotaWindowHours == null ? "Monthly API Cost limit" : "API Cost limit");
  const { resetsAt } = usage;
  return { message: resetsAt ? `${label} reached. The allowance resets at ${resetsAt}.` : `${label} reached.`, resetsAt };
}

export async function enforceMonthlyQuota(ctx) {
  const quota = await checkMonthlyKeyQuota(ctx);
  if (!quota) return null;
  return errorResponse(429, quota.message, quota.resetsAt ? {
    "Retry-After": new Date(quota.resetsAt).toUTCString(),
  } : null);
}

export function unmeteredOperation(operation, ctx) {
  const meter = ctx?.monthlyTokenLimit != null ? "token" : "API Cost";
  return errorResponse(403, `${operation} has no ${meter} meter and is unavailable for keys with this limit.`);
}

export async function runWithKeyQuota(ctx, dispatch, { drainOnCancel = false, resolvedModel } = {}) {
  if (ctx?.monthlyCostLimitUsd == null && ctx?.monthlyTokenLimit == null && !ctx?.modelBudgets) return dispatch();
  const db = await getAdapter();
  const key = ctx.apiKey;
  const owner = randomUUID();
  const now = Date.now();
  // A single atomic write coordinates admissions across workers. An expired
  // lease can be reclaimed after a crash, and only its owner can release it.
  const acquired = db.run(
    `INSERT INTO keyQuotaLeases(apiKey, owner, expiresAt) VALUES (?, ?, ?)
     ON CONFLICT(apiKey) DO UPDATE SET owner = excluded.owner, expiresAt = excluded.expiresAt
     WHERE keyQuotaLeases.expiresAt <= ?`, [key, owner, now + LEASE_MS, now]
  );
  if (!acquired.changes) {
    return errorResponse(429, "Another request is using this key's allowance. Retry after it completes.", { "Retry-After": "1" });
  }
  const heartbeat = setInterval(() => {
    db.run("UPDATE keyQuotaLeases SET expiresAt = ? WHERE apiKey = ? AND owner = ?", [Date.now() + LEASE_MS, key, owner]);
  }, LEASE_MS / 3);
  heartbeat.unref?.();
  function release() {
    clearInterval(heartbeat);
    db.run("DELETE FROM keyQuotaLeases WHERE apiKey = ? AND owner = ?", [key, owner]);
  }

  let streaming = false;
  try {
    // A previous request may have settled between the access check and admission.
    const monthlyDenied = await enforceMonthlyQuota(ctx);
    if (monthlyDenied) return monthlyDenied;
    if (resolvedModel) {
      const denied = await modelBudgetExceeded(ctx, resolvedModel.provider, resolvedModel.model);
      if (denied) return denied;
    }
    const response = await dispatch();
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
    const reader = response.body.getReader();
    let cancelling = false;
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (!done) {
            controller.enqueue(value);
            return;
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
        // Cancellation owns settlement if it interrupted this read.
        if (!cancelling) release();
      },
      async cancel(reason) {
        cancelling = true;
        try {
          if (drainOnCancel) {
            // Image jobs report usage at completion, even if the client leaves.
            while (!(await reader.read()).done) { /* discard remaining events */ }
          } else {
            await reader.cancel(reason);
          }
        } finally {
          release();
        }
      },
    });
    const wrapped = new Response(body, response);
    streaming = true;
    return wrapped;
  } finally {
    if (!streaming) release();
  }
}
