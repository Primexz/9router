import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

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
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
  };
}

export function readMonthlyUsage(db, key, now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1)).toISOString();
  const resetsAt = new Date(Date.UTC(year, month + 1, 1)).toISOString();
  const period = start.slice(0, 7);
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

function keyWithUsage(db, row, includeUsage) {
  const key = rowToKey(row);
  if (includeUsage && key?.monthlyCostLimitUsd != null) {
    key.monthlyUsage = readMonthlyUsage(db, key.key);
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

export async function createApiKey(name, machineId, monthlyCostLimitUsd = null) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    key: result.key,
    machineId,
    monthlyCostLimitUsd,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, monthlyCostLimitUsd) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow, monthlyCostLimitUsd]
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
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, monthlyCostLimitUsd = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, merged.monthlyCostLimitUsd, id]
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
