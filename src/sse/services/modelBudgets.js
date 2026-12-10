import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { getEmbeddingAdapter } from "open-sse/handlers/embeddingProviders/index.js";
import { getModelInfo } from "./model.js";
import { validateModelBudgets, modelBudgetId } from "@/shared/utils/modelBudgets.js";
import { getMonthlyModelUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { errorResponse } from "open-sse/utils/error.js";

// Resolve aliases when saving so a later alias edit cannot move an existing cap.
export async function resolveModelBudgets(input) {
  const error = validateModelBudgets(input);
  if (error) return { error };
  const budgets = {};
  for (const [name, limit] of Object.entries(input)) {
    const { provider, model } = await getModelInfo(name.trim());
    if (!provider || !model || name.includes("*") || name.includes("\0")) return { error: `Choose an individual model for the budget on "${name}".` };
    const id = modelBudgetId(provider, model);
    if (Object.hasOwn(budgets, id)) return { error: `Multiple budgets resolve to "${id}".` };
    budgets[id] = limit;
  }
  return { budgets };
}

export function hasModelBudget(ctx, provider, model) {
  return !!ctx?.modelBudgets && Object.hasOwn(ctx.modelBudgets, modelBudgetId(provider, model));
}

export function hasCostMeter(service, provider) {
  if (service === "video" || service === "search" || service === "fetch") return false;
  if (service === "image") return ["sdwebui", "comfyui", "veoaifree-web"].includes(provider) || !!getImageAdapter(provider)?.reportsUsage;
  if (service === "tts" || service === "stt") {
    const definition = AI_PROVIDERS[provider];
    return provider === "ollama-local" || !definition?.serviceKinds?.includes(service) || definition.noAuth || definition[`${service}Config`]?.authType === "none";
  }
  return true;
}

export function hasTokenMeter(service, provider) {
  if (service === "image") return getImageAdapter(provider)?.reportsUsage === true;
  if (service === "embedding") return getEmbeddingAdapter(provider)?.reportsUsage !== false;
  return !service || ["llm", "imageToText", "systemone"].includes(service);
}

export async function modelBudgetExceeded(ctx, provider, model) {
  if (!hasModelBudget(ctx, provider, model)) return null;
  const id = modelBudgetId(provider, model);
  const usage = await getMonthlyModelUsage(ctx.apiKey);
  if ((usage.spend[id] ?? 0) < ctx.modelBudgets[id]) return null;
  return modelBudgetResponse(usage.resetsAt);
}

export function modelBudgetResponse(resetsAt) {
  return errorResponse(429, `Monthly model budget reached. The allowance resets at ${resetsAt}.`, {
    "Retry-After": new Date(resetsAt).toUTCString(),
  });
}
