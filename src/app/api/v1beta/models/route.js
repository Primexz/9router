import { getKeyAccessContext, permitsTarget, permitsResolvedModel } from "@/sse/services/keyAccess.js";
import { PROVIDER_MODELS } from "@/shared/constants/models";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * GET /v1beta/models - Gemini compatible models list
 * Returns models in Gemini API format
 */
export async function GET(request) {
  try {
    const ctx = await getKeyAccessContext(request);
    const models = [];
    const seen = new Set();

    function addModel({ name, displayName, description, methods = ["generateContent"] }) {
      if (seen.has(name)) return;
      seen.add(name);
      models.push({
        name,
        displayName,
        description,
        supportedGenerationMethods: methods,
        inputTokenLimit: 128000,
        outputTokenLimit: 8192,
      });
    }
    
    for (const [provider, providerModels] of Object.entries(PROVIDER_MODELS)) {
      for (const model of providerModels) {
        const id = `${provider}/${model.id}`;
        if (!ctx?.policy || await permitsTarget(ctx, id)) {
          addModel({
            name: `models/${id}`,
            displayName: model.name || model.id,
            description: `${provider} model: ${model.name || model.id}`,
          });
        }

        if (provider === "gemini") {
          // Native speech resolves the short ID directly to Gemini.
          const allowed = (model.kind || model.type) === "tts"
            ? await permitsResolvedModel(ctx, "gemini", model.id)
            : await permitsTarget(ctx, model.id);
          if (!allowed) continue;
          addModel({
            name: `models/${model.id}`,
            displayName: model.name || model.id,
            description: `Gemini model: ${model.name || model.id}`,
            methods: ["generateContent", "streamGenerateContent"],
          });
        }
      }
    }

    return Response.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json({ error: { message: error.message } }, { status: 500 });
  }
}
