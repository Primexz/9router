import { resolveModelBudgets } from "@/sse/services/modelBudgets.js";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { InvalidKeyQuotaError, readKeyQuota } from "@/shared/utils/keyQuota.js";
import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET() {
  try {
    const keys = await getApiKeys({ includeUsage: true });
    return NextResponse.json({ keys });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const { name, access = KEY_ACCESS_UNRESTRICTED } = body;
    const checked = validateKeyAccessInput(access);
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    const quota = readKeyQuota(body);

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    const { budgets, error } = await resolveModelBudgets(body.modelBudgets === undefined ? {} : body.modelBudgets);
    if (error) return NextResponse.json({ error }, { status: 400 });

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, quota.monthlyCostLimitUsd, checked.value, budgets, quota);

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
      ...quota,
      quotaWindowStartedAt: apiKey.quotaWindowStartedAt,
      access: apiKey.access,
      modelBudgets: apiKey.modelBudgets,
    }, { status: 201 });
  } catch (error) {
    if (error instanceof InvalidKeyQuotaError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
