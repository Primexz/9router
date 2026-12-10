import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getApiKeyById } from "@/lib/db/repos/apiKeysRepo.js";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { readKeyQuota, InvalidKeyQuotaError } from "@/shared/utils/keyQuota.js";
import { checkMonthlyKeyQuota } from "@/sse/services/monthlyQuota.js";
import { inspectKeyRoute } from "@/sse/services/keyAccess.js";
import { resolveModelBudgets } from "@/sse/services/modelBudgets.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";

export async function POST(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.target !== "string" || !body.target.trim() || body.target.length > 256) {
    return Response.json({ error: "Enter a model, alias, or combo ID." }, { status: 400 });
  }
  const access = validateKeyAccessInput(body.access ?? KEY_ACCESS_UNRESTRICTED);
  if (!access.ok) return Response.json({ error: access.error }, { status: 400 });
  let quota;
  try {
    quota = readKeyQuota(body);
  } catch (error) {
    if (!(error instanceof InvalidKeyQuotaError)) throw error;
    return Response.json({ error: error.message }, { status: 400 });
  }
  const { budgets, error } = await resolveModelBudgets(body.modelBudgets === undefined ? {} : body.modelBudgets);
  if (error) return Response.json({ error }, { status: 400 });
  const key = body.keyId ? await getApiKeyById(body.keyId) : null;
  if (body.keyId && !key) return Response.json({ error: "Key not found." }, { status: 404 });

  const ctx = {
    apiKey: key?.key,
    ...quota,
    quotaWindowStartedAt: quota.quotaWindowHours === key?.quotaWindowHours ? key.quotaWindowStartedAt : null,
    policy: access.value.restricted ? access.value : null,
    modelBudgets: Object.keys(budgets).length ? budgets : null,
  };
  const { model } = stripModelContextMarker(body.target.trim());
  const route = await inspectKeyRoute(ctx, model, { operation: "auto", settings: await getSettings() });
  const reason = key?.isActive === false ? "Key is paused." : (await checkMonthlyKeyQuota(ctx))?.message ?? null;
  return Response.json({ eligible: !reason && route.eligible, reason, targets: route.targets });
}
