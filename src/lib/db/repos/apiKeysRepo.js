import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { readKeyQuota } from "@/shared/utils/keyQuota.js";
import { getQuotaWindow } from "@/shared/utils/quotaWindow.js";

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    monthlyCostLimitUsd: row.monthlyCostLimitUsd ?? null,
    monthlyTokenLimit: row.monthlyTokenLimit ?? null,
    providerUsageLimits: JSON.parse(row.providerUsageLimits ?? "null"),
    quotaWindowHours: row.quotaWindowHours ?? null,
    quotaWindowStartedAt: row.quotaWindowStartedAt ?? null,
    modelBudgets: JSON.parse(row.modelBudgets ?? "{}"),
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow, row.accessBlock),
  };
}

function monthWindow(now) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { start, resetsAt, period: start.slice(0, 7) };
}

export function readMonthlyUsage(db, key, now = new Date()) {
  const { start, resetsAt, period } = monthWindow(now);
  const lookup = "SELECT spentUsd FROM keyMonthlySpend WHERE apiKey = ? AND month = ?";
  let total = db.get(lookup, [key, period]);
  if (!total) {
    // Bootstrap existing databases once per key and month. Later usage inserts
    // update this row in the same transaction as the deduplicated history.
    db.run(
      `INSERT OR IGNORE INTO keyMonthlySpend(apiKey, month, spentUsd)
       SELECT ?, ?, COALESCE(SUM(cost), 0) FROM usageHistory
       WHERE apiKey = ? AND timestamp >= ? AND timestamp < ?`,
      [key, period, key, start, resetsAt]
    );
    total = db.get(lookup, [key, period]);
  }
  return { spentUsd: total.spentUsd, resetsAt };
}

export async function getMonthlyKeyUsage(key) {
  return readMonthlyUsage(await getAdapter(), key);
}

export function readMonthlyTokenUsage(db, key, now = new Date()) {
  const { start, resetsAt, period } = monthWindow(now);
  const lookup = "SELECT usedTokens FROM keyMonthlyTokens WHERE apiKey = ? AND month = ?";
  let total = db.get(lookup, [key, period]);
  if (!total) {
    // History and subsequent increments share the same transaction in the usage writer.
    db.run(
      `INSERT OR IGNORE INTO keyMonthlyTokens(apiKey, month, usedTokens)
       SELECT ?, ?, COALESCE(SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)), 0)
       FROM usageHistory WHERE apiKey = ? AND timestamp >= ? AND timestamp < ?`,
      [key, period, key, start, resetsAt]
    );
    total = db.get(lookup, [key, period]);
  }
  return { usedTokens: total.usedTokens, resetsAt };
}

export async function getMonthlyTokenUsage(key) {
  return readMonthlyTokenUsage(await getAdapter(), key);
}

export function readQuotaWindowUsage(db, key, hours, anchor, now = new Date()) {
  const window = getQuotaWindow(hours, anchor, now);
  const { startsAt, resetsAt } = window;
  const params = [key, startsAt, resetsAt];
  const lookup = "SELECT spentUsd, usedTokens FROM keyWindowUsage WHERE apiKey = ? AND startsAt = ? AND resetsAt = ?";
  let total = db.get(lookup, params);
  if (!total) {
    // Earlier events come from history. Subsequent events update this row in the usage transaction.
    db.run(
      `INSERT OR IGNORE INTO keyWindowUsage(apiKey, startsAt, resetsAt, spentUsd, usedTokens)
       SELECT ?, ?, ?, COALESCE(SUM(cost), 0), COALESCE(SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)), 0)
       FROM usageHistory WHERE apiKey = ? AND timestamp >= ? AND timestamp < ?`,
      [...params, ...params]
    );
    total = db.get(lookup, params);
  }
  return { ...window, ...total };
}

export async function getQuotaWindowUsage(key, hours, anchor) {
  return readQuotaWindowUsage(await getAdapter(), key, hours, anchor);
}

// The empty model ID marks a month whose pre-upgrade history has been counted.
// The caller holds a transaction when initializing or incrementing this ledger.
export function initializeModelSpend(db, key, month) {
  const marker = db.run("INSERT OR IGNORE INTO keyModelSpend(apiKey, month, modelId) VALUES (?, ?, '')", [key, month]);
  if (!marker.changes) return;
  const { start, resetsAt } = monthWindow(new Date(month + "-01T00:00:00Z"));
  db.run(`INSERT INTO keyModelSpend(apiKey, month, modelId, spentUsd)
    SELECT ?, ?, LOWER(provider || '/' || model), SUM(cost) FROM usageHistory
    WHERE apiKey = ? AND timestamp >= ? AND timestamp < ? AND provider IS NOT NULL AND model IS NOT NULL AND cost > 0
    GROUP BY LOWER(provider || '/' || model)`, [key, month, key, start, resetsAt]);
}

export function readMonthlyModelUsage(db, key, now = new Date()) {
  const { start, resetsAt, period: month } = monthWindow(now);
  if (!key) return { spend: {}, resetsAt };
  const rows = db.all("SELECT modelId, spentUsd FROM keyModelSpend WHERE apiKey = ? AND month = ?", [key, month]);
  // Preview and export may run before this key has incurred its first new charge.
  const totals = rows.length ? rows : db.all(`SELECT LOWER(provider || '/' || model) AS modelId, SUM(cost) AS spentUsd
    FROM usageHistory WHERE apiKey = ? AND timestamp >= ? AND timestamp < ? AND cost > 0
    GROUP BY LOWER(provider || '/' || model)`, [key, start, resetsAt]);
  return { spend: Object.fromEntries(totals.filter(row => row.modelId).map(row => [row.modelId, row.spentUsd])), resetsAt };
}

export async function getMonthlyModelUsage(key) {
  return readMonthlyModelUsage(await getAdapter(), key);
}

function keyWithUsage(db, row, includeUsage) {
  const key = rowToKey(row);
  if (includeUsage && key) {
    if (key.quotaWindowHours != null) {
      key.quotaWindowUsage = readQuotaWindowUsage(db, key.key, key.quotaWindowHours, key.quotaWindowStartedAt);
    } else {
      if (key.monthlyCostLimitUsd != null) key.monthlyUsage = readMonthlyUsage(db, key.key);
      if (key.monthlyTokenLimit != null) key.monthlyTokenUsage = readMonthlyTokenUsage(db, key.key);
    }
    if (Object.keys(key.modelBudgets).length) key.modelUsage = readMonthlyModelUsage(db, key.key);
  }
  return key;
}

export async function getApiKeys({ includeUsage = false } = {}) {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map((row) => keyWithUsage(db, row, includeUsage));
}

export async function getApiKeyById(id, { includeUsage = false } = {}) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return keyWithUsage(db, row, includeUsage);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, monthlyCostLimitUsd = null, access = KEY_ACCESS_UNRESTRICTED, modelBudgets = {}, keyQuota = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const quota = readKeyQuota({ monthlyCostLimitUsd, ...keyQuota });
  const createdAt = new Date().toISOString();
  const apiKey = {
    id: uuidv4(),
    name,
    key: result.key,
    machineId,
    modelBudgets,
    ...quota,
    quotaWindowStartedAt: quota.quotaWindowHours == null ? null : createdAt,
    isActive: true,
    createdAt,
    access,
  };
  const cols = keyAccessToColumns(access);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, accessBlock, modelBudgets, monthlyCostLimitUsd, monthlyTokenLimit, providerUsageLimits, quotaWindowHours, quotaWindowStartedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow, cols.accessBlock, JSON.stringify(modelBudgets), quota.monthlyCostLimitUsd, quota.monthlyTokenLimit, JSON.stringify(quota.providerUsageLimits), quota.quotaWindowHours, apiKey.quotaWindowStartedAt]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    if (merged.monthlyCostLimitUsd == null && merged.monthlyTokenLimit == null && !Object.hasOwn(data, "quotaWindowHours")) {
      merged.quotaWindowHours = null;
    }
    const quota = readKeyQuota(merged);
    let quotaWindowStartedAt = null;
    if (quota.quotaWindowHours != null) {
      quotaWindowStartedAt = quota.quotaWindowHours === row.quotaWindowHours
        ? row.quotaWindowStartedAt : new Date().toISOString();
    }
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, accessBlock = ?, modelBudgets = ?, monthlyCostLimitUsd = ?, monthlyTokenLimit = ?, providerUsageLimits = ?, quotaWindowHours = ?, quotaWindowStartedAt = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, cols.accessBlock, JSON.stringify(merged.modelBudgets), quota.monthlyCostLimitUsd, quota.monthlyTokenLimit, JSON.stringify(quota.providerUsageLimits), quota.quotaWindowHours, quotaWindowStartedAt, id]
    );
    result = keyWithUsage(db, db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]), true);
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive FROM apiKeys WHERE key = ?`, [key]);
  if (!row) return false;
  return row.isActive === 1 || row.isActive === true;
}
