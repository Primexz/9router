import { getKeyAccessContext, permitsTarget } from "@/sse/services/keyAccess.js";
import { ollamaModels } from "open-sse/config/ollamaModels.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

export async function GET(request) {
  const ctx = await getKeyAccessContext(request);
  const models = [];
  for (const model of ollamaModels.models) {
    if (await permitsTarget(ctx, model.name)) models.push(model);
  }
  return new Response(JSON.stringify({ models }), {
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}

