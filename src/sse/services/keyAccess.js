// Model policies match resolved targets. Allowlisting a combo grants its members
// through that combo. Blocklisting a model excludes it throughout dispatch.
import { augmentModelsWithCapacityAdapter } from "open-sse/services/capacityAdapter.js";
import { DEFAULT_SYSTEMONE_ROUTER_MODEL } from "open-sse/services/systemoneRouter.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { hasCostMeter, hasTokenMeter, modelBudgetExceeded, modelBudgetResponse } from "./modelBudgets.js";
import { getMonthlyModelUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { enforceMonthlyQuota, unmeteredOperation } from "./monthlyQuota.js";
import { extractClientApiKey } from "@/shared/utils/extractClientApiKey.js";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getModelInfo, getComboModels } from "./model.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import {
  KEY_ACCESS_COMBO_OWNER,
  KEY_ACCESS_PROVIDER_AS_MODEL_KINDS,
  keyAccessDeniedMessage,
} from "@/shared/constants/keyAccess.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";

export { extractClientApiKey };

const lower = (s) => String(s).toLowerCase();
const canonicalModel = (provider, model) => lower(`${provider}/${model}`);

/**
 * Access context for the request's key, or null when the request is
 * unrestricted (no recognized key, or a key with no access rules or quotas).
 * Keys are only authenticated elsewhere (middleware / requireApiKey); this only
 * decides what an identified key may call.
 */
export async function getKeyAccessContext(request) {
  const apiKey = extractClientApiKey(request);
  if (!apiKey) return null;
  const record = await getApiKeyByKey(apiKey);
  const access = record?.access?.restricted ? record.access : null;
  // An explicitly empty blocklist permits even operations without a model field.
  const policy = access?.block?.length === 0 ? null : access;
  const modelBudgets = Object.keys(record?.modelBudgets || {}).length ? record.modelBudgets : null;
  if (!policy && !modelBudgets && record?.monthlyCostLimitUsd == null &&
      record?.monthlyTokenLimit == null && !record?.providerUsageLimits) return null;
  return {
    keyId: record.id,
    keyName: record.name || record.id,
    policy,
    modelBudgets,
    apiKey,
    monthlyCostLimitUsd: record.monthlyCostLimitUsd,
    monthlyTokenLimit: record.monthlyTokenLimit,
    providerUsageLimits: record.providerUsageLimits,
    quotaWindowHours: record.quotaWindowHours,
    quotaWindowStartedAt: record.quotaWindowStartedAt,
    _sets: null,
  };
}

// Resolve the policy and combo catalog once per request.
async function getAccessSets(ctx) {
  if (ctx._sets) return ctx._sets;
  const catalog = new Map((await getCombos()).map((combo) => [combo.name, combo.models]));
  const comboNames = new Set(Array.from(catalog.keys(), lower));
  const combos = new Set();
  const models = new Set();
  const providers = new Set();
  for (const entry of ctx.policy.block ?? ctx.policy.allow) {
    const key = lower(entry);
    if (comboNames.has(key)) {
      combos.add(key);
      continue;
    }
    const info = await getModelInfo(entry);
    if (info?.provider && info.model) models.add(canonicalModel(info.provider, info.model));
    if (!entry.includes("/")) providers.add(lower(resolveProviderId(entry)));
  }
  ctx._sets = { combos, models, providers, catalog };
  return ctx._sets;
}

function permits(ctx, listed) {
  return ctx.policy.block ? !listed : listed;
}

export async function permitsResolvedModel(ctx, provider, model) {
  if (!ctx?.policy) return true;
  if (!provider || !model) return false;
  const sets = await getAccessSets(ctx);
  return permits(ctx, sets.models.has(canonicalModel(provider, model)));
}

async function permitsModel(ctx, name) {
  const info = await getModelInfo(name);
  if (!info?.provider) {
    const sets = await getAccessSets(ctx);
    return !ctx.policy.block && sets.combos.has(lower(name));
  }
  return permitsResolvedModel(ctx, info.provider, info.model);
}

// A combo target is usable when at least one of its original members is usable.
export async function permitsTarget(ctx, name, ancestors = []) {
  if (!ctx?.policy) return true;
  if (typeof name !== "string" || !name) return false;
  const sets = await getAccessSets(ctx);
  if (!sets.catalog.has(name) || name.includes("/")) return permitsModel(ctx, name);
  if (!ctx.policy.block) return sets.combos.has(lower(name));
  if (ancestors.includes(name) || sets.combos.has(lower(name))) return false;
  const path = [...ancestors, name];
  for (const member of sets.catalog.get(name) || []) {
    if (await permitsTarget(ctx, member, path)) return true;
  }
  return false;
}

// Keep nested combo boundaries so their own routing strategies still apply.
// The ancestor path excludes cycles without removing shared sibling branches.
export async function filterComboMembers(ctx, name, members, { providers = false, ancestors = [] } = {}) {
  if (!ctx?.policy?.block || !members) return members;
  const sets = await getAccessSets(ctx);
  if (sets.combos.has(lower(name)) || ancestors.includes(name)) return [];
  const path = [...ancestors, name];
  const eligible = [];
  for (const member of members) {
    if (typeof member !== "string" || !member) continue;
    if (providers) {
      if (!sets.providers.has(lower(resolveProviderId(member)))) eligible.push(member);
    } else if (await permitsTarget(ctx, member, path)) {
      eligible.push(member);
    }
  }
  return eligible;
}

export function keyAccessDeniedResponse(ctx, requested) {
  log.warn("AUTH", `key-access: key "${ctx.keyName}" denied "${requested}"`);
  return errorResponse(HTTP_STATUS.FORBIDDEN, keyAccessDeniedMessage(requested));
}

// Callers that expand combos pass their already-filtered members so admission
// and dispatch use the same candidates.
export async function enforceKeyAccess(ctx, requested, members) {
  if (!ctx?.policy) return enforceMonthlyQuota(ctx);
  if (typeof requested !== "string" || !requested) return keyAccessDeniedResponse(ctx, String(requested ?? ""));
  if (members === undefined) members = await filterComboMembers(ctx, requested, await getComboModels(requested));
  const sets = await getAccessSets(ctx);
  const allowed = members
    ? members.length > 0 && permits(ctx, sets.combos.has(lower(requested)))
    : await permitsModel(ctx, requested);
  return allowed ? enforceMonthlyQuota(ctx) : keyAccessDeniedResponse(ctx, requested);
}

export async function enforceKeyAccessResolved(ctx, requested, provider, model) {
  const allowed = await permitsResolvedModel(ctx, provider, model);
  if (!allowed) return keyAccessDeniedResponse(ctx, requested || `${provider || ""}/${model || ""}`);
  return await modelBudgetExceeded(ctx, provider, model) || enforceMonthlyQuota(ctx);
}

export async function enforceKeyAccessProvider(ctx, requested, members) {
  if (!ctx?.policy) return enforceMonthlyQuota(ctx);
  if (typeof requested !== "string" || !requested) return keyAccessDeniedResponse(ctx, String(requested ?? ""));
  const sets = await getAccessSets(ctx);
  const allowed = members
    ? members.length > 0 && permits(ctx, sets.combos.has(lower(requested)))
    : permits(ctx, sets.providers.has(lower(resolveProviderId(requested))));
  return allowed ? enforceMonthlyQuota(ctx) : keyAccessDeniedResponse(ctx, requested);
}

export async function filterAdapterModels(ctx, augmented, original, ancestors = []) {
  if ((!ctx?.policy && !ctx?.modelBudgets) || !Array.isArray(augmented)) return augmented;
  const keep = new Set(original || []);
  const out = [];
  for (const member of augmented) {
    if (!keep.has(member)) {
      if (!await permitsTarget(ctx, member, ancestors)) continue;
      if (ctx.modelBudgets && !(await inspectKeyRoute(ctx, member, { ancestors })).eligible) continue;
    }
    out.push(member);
  }
  return out;
}

export async function filterModelsListForKey(ctx, list) {
  if (!ctx?.policy || !Array.isArray(list)) return list;
  const sets = await getAccessSets(ctx);
  const out = [];
  for (const entry of list) {
    if (!entry?.id) continue;
    const providers = KEY_ACCESS_PROVIDER_AS_MODEL_KINDS.includes(entry.kind);
    if (entry.owned_by === KEY_ACCESS_COMBO_OWNER) {
      if (!permits(ctx, sets.combos.has(lower(entry.id)))) continue;
      if (ctx.policy.block) {
        const eligible = await filterComboMembers(ctx, entry.id, sets.catalog.get(entry.id), { providers });
        if (!eligible?.length) continue;
      }
    } else {
      const info = await getModelInfo(entry.id);
      if (!info?.provider) continue;
      const listed = providers ? sets.providers.has(lower(info.provider)) : sets.models.has(canonicalModel(info.provider, info.model));
      if (!permits(ctx, listed)) continue;
    }
    out.push(entry);
  }
  return out;
}

// Evaluate the configured route without choosing a provider account. Keep the
// outer combo's allow grant, but check a blocklist and budgets at every leaf.
export async function inspectKeyRoute(ctx, requested, { operation, service, ancestors = [], inherited = false, settings } = {}) {
  const combos = new Map((await getCombos()).map(combo => [combo.name, combo]));
  const usage = ctx?.modelBudgets ? await getMonthlyModelUsage(ctx.apiKey) : null;
  const sets = ctx?.policy ? await getAccessSets(ctx) : null;
  const targets = [];
  let budgetHit = false;
  const isPreview = operation === "auto";
  if (isPreview) {
    service = combos.get(requested)?.kind;
    if (!service) {
      const { provider, model } = await getModelInfo(requested);
      const entry = provider && getModelsByProviderId(provider).find(candidate => candidate.id === model);
      service = entry?.kind || entry?.type || "llm";
    }
    operation = ({ webSearch: "search", webFetch: "fetch" })[combos.get(requested)?.kind];
    const webModel = /^([^/]+)\/(search|fetch)$/.exec(requested);
    if (!operation && webModel) {
      requested = webModel[1];
      operation = webModel[2];
    }
  }

  // These calls depend on the input or combo strategy. Show them separately
  // from ordinary failover seats and never let them admit a denied target.
  async function previewExtra(name, members, path, isCombo) {
    if (!settings || operation || (service && !["llm", "imageToText"].includes(service))) return;
    const cfg = settings.comboStrategies?.[name] || {};
    const strategy = isCombo && (cfg.fallbackStrategy || settings.comboStrategy || "fallback");
    if (strategy === "fusion") {
      if (members.length > 1 && cfg.judgeModel?.trim()) await visit(cfg.judgeModel.trim(), path, true, "fusion judge");
      return;
    }
    const adapters = new Set();
    for (const cap of ["vision", "pdf", "audioInput", "videoInput"]) {
      for (const m of augmentModelsWithCapacityAdapter(members, new Set([cap]), settings)) {
        if (!members.includes(m)) adapters.add(m);
      }
    }
    for (const m of adapters) await visit(m, path, false, "capacity adapter");
    if (strategy === "smart" && members.length + adapters.size > 1) {
      await visit(cfg.routerModel?.trim() || DEFAULT_SYSTEMONE_ROUTER_MODEL, path, true, "smart router");
    }
  }

  async function visit(name, path, throughCombo, via) {
    const expandsCombos = !throughCombo || (!operation && service !== "image" && service !== "tts");
    const combo = !name.includes("/") && expandsCombos && combos.get(name);
    let id = name;
    let status = "eligible";
    let children = null;
    const applyPolicy = ctx?.policy && (!throughCombo || ctx.policy.block);
    if (combo) {
      children = [];
      if (applyPolicy && !permits(ctx, sets.combos.has(lower(name)))) status = "blocked";
      else if (path.includes(name)) status = "cycle";
      else {
        for (const member of combo.models || []) {
          if (typeof member !== "string" || !member) continue;
          if ((await visit(member, [...path, name], true, via)).eligible) children.push(member);
        }
        if (children.length) {
          if (!via) await previewExtra(name, children, [...path, name], true);
          return { eligible: true, members: children };
        }
        status = "no eligible members";
      }
    } else {
      const info = operation ? { provider: resolveProviderId(name), model: operation } : await getModelInfo(name);
      if (!info?.provider || !info.model) status = "unresolved";
      else {
        id = canonicalModel(info.provider, info.model);
        const listed = operation ? sets?.providers.has(lower(info.provider)) : sets?.models.has(id);
        if (applyPolicy && !permits(ctx, listed)) status = "blocked";
        else if (Object.hasOwn(ctx?.modelBudgets || {}, id)) {
          if ((usage.spend[id] ?? 0) >= ctx.modelBudgets[id]) {
            status = "model budget reached";
            budgetHit = true;
          } else if (!hasCostMeter(operation || service, info.provider) || via === "smart router") status = "unmetered operation";
        } else if (ctx?.monthlyCostLimitUsd != null && !operation && !hasCostMeter(service, info.provider)) {
          status = "unmetered operation";
        }
        if (status === "eligible" && ctx?.monthlyTokenLimit != null &&
            (!hasTokenMeter(operation || service, info.provider) || via === "smart router")) {
          status = "unmetered operation";
        }
      }
    }
    const usageThreshold = !combo && status === "eligible" ? ctx?.providerUsageLimits?.[id.split("/")[0]] : undefined;
    if (isPreview && usageThreshold === 0) status = "blocked by 0% provider threshold";
    targets.push({ target: id, path: [...path, name], status, via, ...(usageThreshold > 0 && { usageThreshold }) });
    if (status === "eligible" && !throughCombo && !combo && !via) await previewExtra(name, [name], [name], false);
    return { eligible: status === "eligible", members: children };
  }
  const route = await visit(requested, ancestors, inherited);
  return { ...route, targets, budgetHit, resetsAt: usage?.resetsAt };
}

export async function dispatchWithinModelBudget(ctx, name, members, dispatch, options) {
  if (!ctx?.modelBudgets && (ctx?.monthlyTokenLimit == null || !options)) return dispatch(members);
  const route = await inspectKeyRoute(ctx, name, options);
  if (!route.eligible) {
    if (route.budgetHit) return modelBudgetResponse(route.resetsAt);
    if (route.targets.some(row => row.status === "unmetered operation")) return unmeteredOperation(name, ctx);
    return keyAccessDeniedResponse(ctx, name);
  }
  return dispatch(route.members);
}
