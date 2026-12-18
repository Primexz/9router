import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_, credentials) => credentials }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyAwareFetch }));

const { getProviderCredentials } = await import("@/sse/services/auth.js");
const { handleComboChat } = await import("open-sse/services/combo.js");
const { default: codexImageAdapter } = await import("open-sse/handlers/imageProviders/codex.js");
const log = { info: vi.fn(), warn: vi.fn() };
const sessionReset = "2099-01-01T04:30:00Z";
const weeklyReset = "2099-01-06T08:00:00Z";
const codexWindow = (used_percent, limit_window_seconds, reset_at) => ({ used_percent, limit_window_seconds, reset_at });
const windows = (session, weekly) => ({
  primary_window: codexWindow(session, 18000, sessionReset),
  secondary_window: codexWindow(weekly, 604800, weeklyReset),
});
const account = (id, providerSpecificData) => ({ id, accessToken: id, authType: "oauth", providerSpecificData });
const quotaOptions = (provider, threshold = 50) => ({ keyAccess: { providerUsageLimits: { [provider]: threshold } } });
const select = (provider, options, model = "test-model") => getProviderCredentials(provider, null, model, options);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getProviderConnections.mockResolvedValue([account("first")]);
  mocks.getSettings.mockResolvedValue({});
});

describe("provider quota admission", () => {
  it.each([
    [50, 20, sessionReset],
    [20, 50, weeklyReset],
    [50, 55, weeklyReset],
  ])("enforces 5-hour usage of %s and weekly usage of %s independently", async (session, weekly, resetAt) => {
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({ rate_limit: windows(session, weekly) }));
    const { providerQuotaError } = await select("codex", quotaOptions("codex"));
    expect(providerQuotaError.status).toBe(429);
    expect(providerQuotaError.headers.get("Retry-After")).toBe(new Date(resetAt).toUTCString());
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("uses Spark's own windows and skips an exhausted or unverifiable connection", async () => {
    mocks.getProviderConnections.mockResolvedValue([account("first"), account("second"), account("third")]);
    mocks.proxyAwareFetch
      .mockResolvedValueOnce(Response.json({ rate_limit: windows(2, 2), spark_rate_limit: windows(5, 65) }))
      .mockResolvedValueOnce(Response.json({ spark_rate_limit: windows(1, undefined) }))
      .mockResolvedValueOnce(Response.json({ rate_limit: windows(98, 96), spark_rate_limit: windows(5, 15) }));
    expect((await select("cx", quotaOptions("codex"), "gpt-5.3-codex-spark")).connectionId).toBe("third");
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(3);
    expect((await select("codex")).connectionId).toBe("first");
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(3);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("returns a temporary error when usage could not be verified and tries another combo member", async () => {
    mocks.proxyAwareFetch.mockResolvedValue(new Response(null, { status: 503 }));
    const { providerQuotaError } = await select("codex", quotaOptions("codex"));
    expect(providerQuotaError.status).toBe(503);
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(providerQuotaError)
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "fallback" } }] }));
    const response = await handleComboChat({
      body: {}, models: ["cx/test-model", "openai/gpt-4o"], handleSingleModel, log,
    });
    expect(response.status).toBe(200);
    expect(handleSingleModel.mock.calls.map(([, model]) => model)).toEqual(["cx/test-model", "openai/gpt-4o"]);
  });

  it("uses the review windows for a model in Codex's review quota family", async () => {
    mocks.getProviderConnections.mockResolvedValue([account("first", { workspaceId: "workspace-1" })]);
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({
      rate_limit: windows(4, 8), code_review_rate_limit: windows(15, 80),
    }));
    const { providerQuotaError } = await select("codex", quotaOptions("codex"), "codex-auto-review");
    expect(providerQuotaError.status).toBe(429);
    expect(providerQuotaError.headers.get("Retry-After")).toBe(new Date(weeklyReset).toUTCString());
    expect(mocks.proxyAwareFetch.mock.calls[0][1].headers["ChatGPT-Account-ID"]).toBe("workspace-1");
  });

  it.each([
    ["stored", "image-account", "image-account"],
    ["ID token", undefined, "token-account"],
  ])("uses the %s image account for quota checks even with a separate Codex workspace", async (_, chatgptAccountId, expectedAccount) => {
    const connection = account("first", { workspaceId: "chat-workspace", chatgptAccountId });
    const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "token-account" } };
    connection.idToken = `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
    mocks.getProviderConnections.mockResolvedValue([connection]);
    mocks.proxyAwareFetch.mockImplementation(async (_, { headers }) => {
      const used = headers["ChatGPT-Account-ID"] === expectedAccount ? 55 : 5;
      return Response.json({ rate_limit: windows(used, 1) });
    });

    const options = quotaOptions("codex");
    const [image, chat] = await Promise.all([
      select("codex", { ...options, service: "image" }, "gpt-image-2"),
      select("codex", options),
    ]);
    expect(image.providerQuotaError.status).toBe(429);
    expect(chat.connectionId).toBe("first");
    expect(codexImageAdapter.buildHeaders(connection)["chatgpt-account-id"]).toBe(expectedAccount);
    expect(mocks.proxyAwareFetch.mock.calls.map(([, { headers }]) => headers["ChatGPT-Account-ID"]))
      .toEqual(expect.arrayContaining([expectedAccount, "chat-workspace"]));
  });

  it("only updates round-robin state for the admitted account", async () => {
    const first = { ...account("first"), isActive: true, priority: 1 };
    const second = { ...account("second"), isActive: true, priority: 2 };
    mocks.getSettings.mockResolvedValue({ fallbackStrategy: "round-robin" });
    mocks.getProviderConnections.mockResolvedValue([first, second]);
    mocks.getProviderConnectionById.mockResolvedValue(second);
    mocks.proxyAwareFetch
      .mockResolvedValueOnce(Response.json({ rate_limit: windows(95, 10) }))
      .mockResolvedValueOnce(Response.json({ rate_limit: windows(5, 10) }));

    expect((await select("codex", quotaOptions("codex"))).connectionId).toBe("second");
    expect(mocks.updateProviderConnection.mock.calls).toEqual([
      ["second", { lastUsedAt: expect.any(String), consecutiveUseCount: 1 }],
    ]);
  });

  it("keeps the next unrestricted round-robin choice after every account is over the threshold", async () => {
    const first = { ...account("first"), priority: 1 };
    const second = { ...account("second"), priority: 2 };
    mocks.getSettings.mockResolvedValue({ fallbackStrategy: "round-robin" });
    mocks.getProviderConnections.mockResolvedValue([first, second]);
    mocks.proxyAwareFetch.mockImplementation(async () => Response.json({ rate_limit: windows(95, 10) }));

    expect((await select("codex", quotaOptions("codex"))).providerQuotaError.status).toBe(429);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
    expect((await select("codex")).connectionId).toBe("first");
  });

  it("counts concurrent admissions without losing round-robin increments", async () => {
    const connection = { ...account("first"), isActive: true, lastUsedAt: sessionReset, consecutiveUseCount: 1 };
    mocks.getSettings.mockResolvedValue({ fallbackStrategy: "round-robin" });
    mocks.getProviderConnections.mockImplementation(async () => [{ ...connection }]);
    mocks.getProviderConnectionById.mockImplementation(async () => ({ ...connection }));
    mocks.updateProviderConnection.mockImplementation(async (_, changes) => Object.assign(connection, changes));
    mocks.proxyAwareFetch.mockImplementation(async () => Response.json({ rate_limit: windows(10, 10) }));

    await Promise.all([select("codex", quotaOptions("codex")), select("codex", quotaOptions("codex"))]);
    expect(mocks.updateProviderConnection.mock.calls.map(([, changes]) => changes.consecutiveUseCount)).toEqual([2, 3]);
  });

  it("preserves the provider quota response when all combo members are blocked", async () => {
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({ rate_limit: windows(50, 5) }));
    const { providerQuotaError } = await select("codex", quotaOptions("codex"));
    const result = await handleComboChat({
      body: {}, models: ["cx/model-a", "cx/model-b"], handleSingleModel: async () => providerQuotaError, log,
    });
    expect(result.status).toBe(429);
    expect(result.headers.get("Retry-After")).toBe(new Date(sessionReset).toUTCString());
  });

  it.each([
    [{ quota_snapshots: { premium_interactions: { entitlement: 200, quota_remaining: 100 } } }, undefined, 429],
    [{ token_based_billing: true, quota_snapshots: { premium_interactions: { entitlement: 20, credits_used: 10 } } }, undefined, 429],
    [{ token_based_billing: true, quota_snapshots: { premium_interactions: { unlimited: true, credits_used: 5 } } }, 10, 429],
    [{ monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 25 } }, undefined, 429],
    [{ monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 40 } }, undefined, 200],
    [{ quota_snapshots: { premium_interactions: { entitlement: 200 } } }, undefined, 503],
    [{ quota_snapshots: { premium_interactions: { unlimited: true } } }, undefined, 503],
  ])("evaluates the reported Copilot quota %#", async (usage, aiCreditLimit, status) => {
    mocks.getProviderConnections.mockResolvedValue([account("first", { aiCreditLimit })]);
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({ quota_reset_date: weeklyReset, ...usage }));
    const result = await select("github", quotaOptions("github"));
    expect(result.providerQuotaError?.status ?? 200).toBe(status);
  });

  it("blocks a zero threshold without a provider request", async () => {
    const result = await select("github", quotaOptions("github", 0));
    expect(result.providerQuotaError.status).toBe(429);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("uses a registered API-key provider's finite usage windows for account fallback", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "first", authType: "apikey", apiKey: "test-first" },
      { id: "second", authType: "apikey", apiKey: "test-second" },
    ]);
    function quotaSnapshot(requestsRemaining, tokensRemaining) {
      return new Response(null, { headers: {
        "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": String(requestsRemaining),
        "x-ratelimit-limit-tokens": "1000", "x-ratelimit-remaining-tokens": String(tokensRemaining),
        "x-ratelimit-reset-requests": "1m", "x-ratelimit-reset-tokens": "2m",
      } });
    }
    mocks.proxyAwareFetch.mockResolvedValueOnce(quotaSnapshot(85, 500)).mockResolvedValueOnce(quotaSnapshot(85, 800));

    expect((await select("groq", quotaOptions("groq"))).connectionId).toBe("second");
    mocks.proxyAwareFetch.mockResolvedValueOnce(quotaSnapshot(40, 950)).mockResolvedValueOnce(quotaSnapshot(45, 600));
    const { providerQuotaError } = await select("groq", quotaOptions("groq"));
    expect(providerQuotaError.status).toBe(429);
    expect(providerQuotaError.headers.get("Retry-After")).toBeTruthy();
  });

  it("checks a registered OAuth provider's reported percentage", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(Response.json({
      five_hour: { utilization: 49, resets_at: sessionReset },
      seven_day: { utilization: 51, resets_at: weeklyReset },
    }));
    const { providerQuotaError } = await select("claude", quotaOptions("claude"));
    expect(providerQuotaError.status).toBe(429);
    expect(providerQuotaError.headers.get("Retry-After")).toBe(new Date(weeklyReset).toUTCString());
  });
});
