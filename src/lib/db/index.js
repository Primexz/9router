// Public API barrel — all DB functions
import { getApiKeys, readMonthlyUsage, readMonthlyTokenUsage, readMonthlyModelUsage, readQuotaWindowUsage, initializeModelSpend } from "./repos/apiKeysRepo.js";
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

import { validateModelBudgets } from "@/shared/utils/modelBudgets.js";
import { readKeyQuota } from "@/shared/utils/keyQuota.js";
import { HOUR_MS, isQuotaTimestamp } from "@/shared/utils/quotaWindow.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData, getTokenActivity,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: (await getApiKeys()).map(key => ({
      ...key,
      monthlyUsage: readMonthlyUsage(db, key.key),
      monthlyTokenUsage: readMonthlyTokenUsage(db, key.key),
      modelUsage: readMonthlyModelUsage(db, key.key),
      ...(key.quotaWindowHours != null && {
        quotaWindowUsage: readQuotaWindowUsage(db, key.key, key.quotaWindowHours, key.quotaWindowStartedAt),
      }),
    })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      const quota = readKeyQuota(k);
      const anchor = quota.quotaWindowHours == null ? null : k.quotaWindowStartedAt;
      if (quota.quotaWindowHours != null && (!isQuotaTimestamp(anchor) ||
          !isQuotaTimestamp(new Date(Date.parse(anchor) + quota.quotaWindowHours * HOUR_MS).toJSON()))) {
        throw new Error("Invalid custom quota start time");
      }
      const budgets = k.modelBudgets === undefined ? {} : k.modelBudgets;
      const budgetError = validateModelBudgets(budgets);
      if (budgetError || Object.keys(budgets).some(id => !id.includes("/") || id !== id.toLowerCase())) {
        throw new Error(budgetError || "Backup model budgets must contain resolved model IDs.");
      }
      const cols = keyAccessToColumns(access);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, accessBlock, modelBudgets, monthlyCostLimitUsd, monthlyTokenLimit, providerUsageLimits, quotaWindowHours, quotaWindowStartedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow, cols.accessBlock, JSON.stringify(budgets), quota.monthlyCostLimitUsd, quota.monthlyTokenLimit, JSON.stringify(quota.providerUsageLimits), quota.quotaWindowHours, anchor]
      );
      if (k.modelUsage != null) {
        const { spend, resetsAt } = k.modelUsage;
        if (!spend || typeof spend !== "object" || Array.isArray(spend) ||
          Object.entries(spend).some(([id, usd]) => !id.includes("/") || !Number.isFinite(usd) || usd < 0)) {
          throw new Error("Invalid monthly model usage");
        }
        const now = new Date();
        if (resetsAt === readMonthlyModelUsage(db, k.key, now).resetsAt) {
          const month = now.toISOString().slice(0, 7);
          initializeModelSpend(db, k.key, month);
          for (const [id, usd] of Object.entries(spend)) {
            db.run(`INSERT INTO keyModelSpend(apiKey, month, modelId, spentUsd) VALUES (?, ?, ?, ?)
              ON CONFLICT(apiKey, month, modelId) DO UPDATE SET spentUsd = MAX(spentUsd, excluded.spentUsd)`,
              [k.key, month, id.toLowerCase(), usd]);
          }
        }
      }
      if (k.monthlyUsage != null) {
        const { spentUsd, resetsAt } = k.monthlyUsage;
        if (!Number.isFinite(spentUsd) || spentUsd < 0 || !/^\d{4}-\d{2}-01T00:00:00\.000Z$/.test(resetsAt)) {
          throw new Error("Invalid monthly API key usage");
        }
        const now = new Date();
        const local = readMonthlyUsage(db, k.key, now);
        if (resetsAt === local.resetsAt) {
          db.run("UPDATE keyMonthlySpend SET spentUsd = MAX(spentUsd, ?) WHERE apiKey = ? AND month = ?",
            [spentUsd, k.key, now.toISOString().slice(0, 7)]);
        }
      }
      if (k.monthlyTokenUsage != null) {
        const { usedTokens, resetsAt } = k.monthlyTokenUsage;
        if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !/^\d{4}-\d{2}-01T00:00:00\.000Z$/.test(resetsAt)) {
          throw new Error("Invalid monthly token usage");
        }
        const now = new Date();
        const local = readMonthlyTokenUsage(db, k.key, now);
        if (resetsAt === local.resetsAt) {
          db.run("UPDATE keyMonthlyTokens SET usedTokens = MAX(usedTokens, ?) WHERE apiKey = ? AND month = ?",
            [usedTokens, k.key, now.toISOString().slice(0, 7)]);
        }
      }
      if (k.quotaWindowUsage != null) {
        const { spentUsd, usedTokens, startsAt, resetsAt } = k.quotaWindowUsage;
        if (anchor == null || !isQuotaTimestamp(startsAt) || !isQuotaTimestamp(resetsAt) ||
            !Number.isFinite(spentUsd) || spentUsd < 0 || !Number.isSafeInteger(usedTokens) || usedTokens < 0) {
          throw new Error("Invalid custom quota usage");
        }
        const local = readQuotaWindowUsage(db, k.key, quota.quotaWindowHours, anchor);
        if (startsAt === local.startsAt && resetsAt === local.resetsAt) {
          db.run(`UPDATE keyWindowUsage SET spentUsd = MAX(spentUsd, ?), usedTokens = MAX(usedTokens, ?)
            WHERE apiKey = ? AND startsAt = ? AND resetsAt = ?`, [spentUsd, usedTokens, k.key, startsAt, resetsAt]);
        }
      }
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
  });

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
