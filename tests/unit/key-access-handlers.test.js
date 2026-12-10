// Per-API-key access control: every /v1 handler type is wired to the gate, the
// gate runs before any credential lookup, and a restricted key calling an allowed
// combo keeps combo failover (real combo.js).
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] },
  ],
  keys: {},
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  getMonthlyKeyUsage: vi.fn(),
  getMonthlyTokenUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async (k) => fx.keys[k] || null,
  getMonthlyKeyUsage: mocks.getMonthlyKeyUsage,
  getMonthlyTokenUsage: mocks.getMonthlyTokenUsage,
}));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => ({ run: () => ({ changes: 1 }) }) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => {
    const a = request.headers.get("Authorization");
    return a?.startsWith("Bearer ") ? a.slice(7) : request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { handleEmbeddings } = await import("../../src/sse/handlers/embeddings.js");
const { handleImageGeneration } = await import("../../src/sse/handlers/imageGeneration.js");
const { handleTts } = await import("../../src/sse/handlers/tts.js");
const { handleStt } = await import("../../src/sse/handlers/stt.js");
const { handleVideoCreate } = await import("../../src/sse/handlers/videoGeneration.js");
const { handleSearch } = await import("../../src/sse/handlers/search.js");
const { handleFetch } = await import("../../src/sse/handlers/fetch.js");
const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
const geminiRoute = await import("../../src/app/api/v1beta/models/[...path]/route.js");
const modelsRoute = await import("../../src/app/api/v1/models/route.js");
const modelsKindRoute = await import("../../src/app/api/v1/models/[...model]/route.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const ROLE = `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n`;
const CONTENT = (t) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`;
const DONE = `data: [DONE]\n\n`;

const auth = (k) => (k ? { Authorization: `Bearer ${k}` } : {});
const post = (path, body, k, extra = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth(k), ...extra },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.keys = {
    "sk-open": { id: "o", name: "open", isActive: true, access: { restricted: false, allow: [] } },
    "sk-combo": { id: "c", name: "combo", isActive: true, access: { restricted: true, allow: ["Main"] } },
    "sk-b": { id: "b", name: "b", isActive: true, access: { restricted: true, allow: ["openai/model-b"] } },
    "sk-empty": { id: "e", name: "empty", isActive: true, access: { restricted: true, allow: [] } },
    "sk-media": {
      id: "m", name: "media", isActive: true,
      access: {
        restricted: true,
        allow: ["openai/text-embedding-3-small", "openai/dall-e-3", "openai/tts-1", "openai/whisper-1",
          "xai/grok-imagine-video", "tavily", "openai/gpt-4o", "gemini/gemini-2.5-flash-preview-tts"],
      },
    },
  };
  mocks.getMonthlyKeyUsage.mockResolvedValue({ spentUsd: 1, resetsAt: "2027-01-01T00:00:00.000Z" });
  mocks.getMonthlyTokenUsage.mockResolvedValue({ usedTokens: 100, resetsAt: "2027-01-01T00:00:00.000Z" });
  mocks.getProviderCredentials.mockResolvedValue(null);
  // model-a always fails upstream (500), so a combo of [model-a, model-b] only
  // succeeds by failing over to model-b.
  mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => (modelInfo.model === "model-a"
    ? {
      success: false, status: 500, error: "upstream error",
      response: new Response(JSON.stringify({ error: { message: "upstream error" } }), { status: 500, headers: { "Content-Type": "application/json" } }),
    }
    : { success: true, response: sse([ROLE, CONTENT(`from-${modelInfo.model}`), DONE]) }));
});

const chat = (model, k) => handleChat(post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "hi" }] }, k));

describe("chat (/v1/chat/completions, /v1/messages, /v1/responses all use handleChat)", () => {
  beforeEach(() => mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" }));

  it.each([true, false])("blocks exhausted keys for stream=%s with authentication optional", async (stream) => {
    fx.keys["sk-open"].monthlyCostLimitUsd = 1;
    const r = await handleChat(post("/v1/chat/completions", { model: "openai/model-b", stream }, "sk-open"));
    expect(r.status).toBe(429);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("preserves the error and reset time through the Ollama alias", async () => {
    fx.keys["sk-open"].monthlyCostLimitUsd = 1;
    const ollama = await import("../../src/app/api/v1/api/chat/route.js");
    const r = await ollama.POST(post("/v1/api/chat", { model: "Main" }, "sk-open"));
    expect(r.status).toBe(429);
    expect((await r.json()).error).toContain("2027-01-01T00:00:00.000Z");
    expect(r.headers.get("Retry-After")).toBeTruthy();
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("unrestricted key reaches the provider for the combo and models", async () => {
    for (const m of ["Main", "openai/model-b"]) {
      expect((await chat(m, "sk-open")).status).toBe(200);
    }
    expect((await chat("openai/model-a", "sk-open")).status).toBe(500); // provider error, not a 403
  });
  it("preserves provider account limits for unlimited keys and keys below budget", async () => {
    mocks.getProviderCredentials.mockResolvedValue({
      allRateLimited: true, retryAfter: "2027-01-01T00:00:00.000Z", retryAfterHuman: "in an hour",
    });
    expect((await chat("openai/model-b", "sk-open")).status).toBe(503);
    expect(mocks.getMonthlyKeyUsage).not.toHaveBeenCalled();
    fx.keys["sk-open"].monthlyCostLimitUsd = 2;
    expect((await chat("openai/model-b", "sk-open")).status).toBe(503);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("skips blocked members in nested combos and denies exhausted routes before checking quota", async () => {
    fx.combos.push({ id: "nested", name: "Outer", models: ["Main", "openai/model-a"] });
    try {
      fx.keys["sk-b"].access = { restricted: true, block: ["openai/model-a"] };
      const response = await chat("Outer", "sk-b");
      expect(await response.text()).toContain("from-model-b");
      expect(mocks.handleChatCore.mock.calls.map(([call]) => call.modelInfo.model)).toEqual(["model-b"]);
      vi.clearAllMocks();
      fx.keys["sk-b"].monthlyCostLimitUsd = 0;
      fx.keys["sk-b"].access.block.push("openai/model-b");
      expect((await chat("Outer", "sk-b")).status).toBe(403);
      expect(mocks.getMonthlyKeyUsage).not.toHaveBeenCalled();
      expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
      expect((await chat("openai/model-c", "sk-b")).status).toBe(429);
    } finally {
      fx.combos.pop();
    }
  });
  it("restricted-to-combo key: combo 200, direct member and unlisted model 403 before any credential lookup", async () => {
    expect((await chat("Main", "sk-combo")).status).toBe(200);
    vi.clearAllMocks();
    for (const m of ["openai/model-a", "openai/model-b", "openai/gpt-4o"]) {
      const r = await chat(m, "sk-combo");
      expect(r.status).toBe(403);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted-to-model-B key: B 200; the combo containing B and model A are 403", async () => {
    expect((await chat("openai/model-b", "sk-b")).status).toBe(200);
    vi.clearAllMocks();
    // Bypass check: a per-member check would skip the failing model-a and serve
    // the combo from model-b. The combo itself is not listed, so it is a 403.
    expect((await chat("Main", "sk-b")).status).toBe(403);
    expect((await chat("openai/model-a", "sk-b")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("empty-list key: 403 on everything", async () => {
    for (const m of ["Main", "openai/model-a", "openai/model-b"]) expect((await chat(m, "sk-empty")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted key on an allowed combo still fails over from an erroring member to the next", async () => {
    const r = await chat("Main", "sk-combo");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("from-model-b");
    const tried = mocks.handleChatCore.mock.calls.map(([a]) => a.modelInfo.model);
    expect(tried).toEqual(["model-a", "model-b"]);
  });
  it("bypass check: a restricted key sent as x-goog-api-key on the Gemini-compatible route is still restricted", async () => {
    const res = await geminiRoute.POST(
      new Request("http://localhost/v1beta/models/openai/model-a:generateContent", {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": "sk-b" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
      { params: Promise.resolve({ path: ["openai", "model-a:generateContent"] }) },
    );
    expect(res.status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
});

// Each non-chat handler: [name, call(model, key), allowedModel, deniedModel]
const handlers = [
  ["embeddings", (m, k) => handleEmbeddings(post("/v1/embeddings", { model: m, input: "x" }, k)), "openai/text-embedding-3-small", "openai/text-embedding-3-large"],
  ["image", (m, k) => handleImageGeneration(post("/v1/images/generations", { model: m, prompt: "x" }, k)), "openai/dall-e-3", "openai/gpt-image-1"],
  ["tts", (m, k) => handleTts(post("/v1/audio/speech", { model: m, input: "x" }, k)), "openai/tts-1", "openai/tts-1-hd"],
  ["stt", (m, k) => {
    const fd = new FormData();
    fd.set("model", m);
    fd.set("file", new Blob([new Uint8Array(4)], { type: "audio/wav" }), "a.wav");
    return handleStt(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", headers: auth(k), body: fd }));
  }, "openai/whisper-1", "groq/whisper-large-v3"],
  ["video", (m, k) => handleVideoCreate(post("/v1/videos/generations", { model: m, prompt: "x" }, k), "generations"), "xai/grok-imagine-video", "xai/grok-imagine-video-pro"],
  ["search", (m, k) => handleSearch(post("/v1/search", { model: m, query: "x" }, k)), "tavily", "exa"],
  ["fetch", (m, k) => handleFetch(post("/v1/web/fetch", { model: m, url: "https://example.com" }, k)), "tavily", "firecrawl"],
  ["systemone", (m, k) => handleSystemone(post("/v1/systemone", { model: m, state: {}, questions: { q: "?" } }, k)), "openai/gpt-4o", "openai/gpt-4.1"],
  ["gemini-native-tts", (m, k) => geminiRoute.POST(
    new Request(`http://localhost/v1beta/models/${m}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", ...auth(k) },
      body: JSON.stringify({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseModalities: ["AUDIO"] } }),
    }),
    { params: Promise.resolve({ path: [`${m}:generateContent`] }) },
  ), "gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"],
];

describe.each(handlers)("%s handler is wired", (_name, call, allowed, denied) => {
  it("applies the token limit and rejects inherently unmetered operations below the limit", async () => {
    fx.keys["sk-media"].monthlyTokenLimit = 100;
    expect((await call(allowed, "sk-media")).status).toBe(429);
    if (!["embeddings", "systemone"].includes(_name)) {
      fx.keys["sk-media"].monthlyTokenLimit = 200;
      const response = await call(allowed, "sk-media");
      expect(response.status).toBe(403);
      expect((await response.json()).error.message).toMatch(/token meter/);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("rejects an exhausted key before provider selection", async () => {
    fx.keys["sk-media"].monthlyCostLimitUsd = 1;
    const r = await call(allowed, "sk-media");
    expect(r.status).toBe(429);
    expect((await r.json()).error.message).toContain("2027-01-01T00:00:00.000Z");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("blocks a selected target before checking quota or credentials", async () => {
    fx.keys["sk-media"].access = { restricted: true, block: [allowed] };
    fx.keys["sk-media"].monthlyCostLimitUsd = 0;
    expect((await call(allowed, "sk-media")).status).toBe(403);
    expect(mocks.getMonthlyKeyUsage).not.toHaveBeenCalled();
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("denies an unlisted model with 403 before any credential lookup", async () => {
    const r = await call(denied, "sk-media");
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toContain(denied);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("lets a listed model through to the credential lookup", async () => {
    const r = await call(allowed, "sk-media");
    expect(r.status).not.toBe(403);
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
  });
  it("leaves an unrestricted key alone", async () => {
    const r = await call(denied, "sk-open");
    expect(r.status).not.toBe(403);
  });
  it("denies everything for the empty-list key", async () => {
    expect((await call(allowed, "sk-empty")).status).toBe(403);
  });
});

it("filters unmetered image combo targets for token-limited keys", async () => {
  fx.keys["sk-open"].monthlyTokenLimit = 200;
  fx.combos.push({ id: "image", name: "MixedImages", kind: "image", models: ["openai/dall-e-3", "cx/gpt-image-2"] });
  try {
    await handleImageGeneration(post("/v1/images/generations", { model: "MixedImages", prompt: "x" }, "sk-open"));
    expect(mocks.getProviderCredentials.mock.calls.map(([provider]) => provider)).toEqual(["codex"]);
  } finally {
    fx.combos.pop();
  }
});

it("blocks native Gemini embeddings before dispatch for token-limited keys", async () => {
  const request = () => post("/v1/embeddings", { model: "gemini/gemini-embedding-001", input: "text" }, "sk-open");
  fx.keys["sk-open"].monthlyTokenLimit = 200;
  const blocked = await handleEmbeddings(request());
  expect(blocked.status).toBe(403);
  expect((await blocked.json()).error.message).toMatch(/token meter/);
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  fx.keys["sk-open"].monthlyTokenLimit = null;
  await handleEmbeddings(request());
  expect(mocks.getProviderCredentials).toHaveBeenCalledWith("gemini", expect.any(Set), "gemini-embedding-001", expect.anything());
});

it("checks provider thresholds for Codex image and transcription and Copilot embeddings", async () => {
  fx.keys["sk-open"].providerUsageLimits = { codex: 50, github: 60 };
  mocks.getProviderCredentials.mockImplementation(async (provider, _, model, { keyAccess, service }) => {
    expect(keyAccess.providerUsageLimits[provider]).toBe(provider === "codex" ? 50 : 60);
    if (model === "gpt-image-2") expect(service).toBe("image");
    return { providerQuotaError: new Response(null, { status: 429 }) };
  });
  for (const [kind, model] of [
    ["image", "cx/gpt-image-2"], ["stt", "cx/transcribe"], ["embeddings", "gh/text-embedding-3-small"],
  ]) {
    const [, call] = handlers.find(([name]) => name === kind);
    expect((await call(model, "sk-open")).status).toBe(429);
  }
});

it.each([
  ["fetch", "ollama", "ollama"],
  ["search", "kimi", "kimi"],
  ["tts", "minimax", "minimax/speech-2.8-hd"],
])("checks generic provider thresholds on %s requests", async (kind, provider, target) => {
  fx.keys["sk-open"].providerUsageLimits = { [provider]: 50 };
  mocks.getProviderCredentials.mockImplementation(async (id, _, __, { keyAccess }) => {
    expect(id).toBe(provider);
    expect(keyAccess.providerUsageLimits[id]).toBe(50);
    return { providerQuotaError: new Response(null, { status: 429 }) };
  });
  const [, call] = handlers.find(([name]) => name === kind);
  expect((await call(target, "sk-open")).status).toBe(429);
});

describe("video: a body without a readable model is denied for restricted keys", () => {
  it("multipart / no model -> 403 for restricted, untouched for unrestricted", async () => {
    const noModel = (k) => handleVideoCreate(post("/v1/videos/generations", { prompt: "x" }, k), "generations");
    expect((await noModel("sk-media")).status).toBe(403);
    expect((await noModel("sk-open")).status).not.toBe(403);
  });
});

describe("/v1/models routes filter by key", () => {
  const list = async (k) => (await (await modelsRoute.GET(new Request("http://localhost/v1/models", { headers: auth(k) }))).json()).data.map((m) => m.id);

  it("unrestricted sees the full catalog; restricted keys see only their entries", async () => {
    const all = await list("sk-open");
    fx.keys["sk-open"].monthlyCostLimitUsd = 0;
    expect(await list("sk-open")).toEqual(all);
    expect(mocks.getMonthlyKeyUsage).not.toHaveBeenCalled();
    expect(all).toContain("Main");
    const someModel = all.find((id) => id.startsWith("openai/"));
    expect(someModel).toBeTruthy();
    fx.keys["sk-mix"] = { id: "x", name: "mix", isActive: true, access: { restricted: true, allow: ["Main", someModel.toUpperCase()] } };
    expect(await list("sk-mix")).toEqual(["Main", someModel]);
    expect(await list("sk-combo")).toEqual(["Main"]);
    expect(await list("sk-empty")).toEqual([]);
    expect(await list(null)).toEqual(all); // no key: unchanged (middleware governs remote access)
  });
  it("/v1/models/{kind} and single-model lookup are filtered too", async () => {
    const kind = async (k, path) => modelsKindRoute.GET(new Request(`http://localhost/v1/models/${path.join("/")}`, { headers: auth(k) }), { params: Promise.resolve({ model: path }) });
    const emb = await (await kind("sk-open", ["embedding"])).json();
    expect(emb.data.length).toBeGreaterThan(0);
    expect((await (await kind("sk-empty", ["embedding"])).json()).data).toEqual([]);
    const all = (await (await modelsRoute.GET(new Request("http://localhost/v1/models"))).json()).data;
    const one = all.find((m) => m.owned_by !== "combo").id;
    expect((await kind("sk-open", one.split("/"))).status).toBe(200);
    expect((await kind("sk-empty", one.split("/"))).status).toBe(404);
  });
});
