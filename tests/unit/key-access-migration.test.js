// Per-API-key access control: a DB written by the previous schema (apiKeys
// without the access columns, schemaVersion 1) upgrades in place; every existing
// key stays unrestricted. Backup export/import carries access, and older backups restore
// as unrestricted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION } from "../../src/lib/db/schema.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function writeLegacyDb(dir) {
  // The apiKeys DDL as it was before the access columns + a stamped v1 _meta.
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '1'), ('backupSchemaVersion', '1')`);
  db.exec(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL)`);
  const ins = db.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)`);
  ins.run("k1", "sk-legacy-one", "Default Key", "m", 1, "2026-09-01T00:00:00.000Z");
  ins.run("k2", "sk-legacy-two", "paused", "m", 0, "2026-09-02T00:00:00.000Z");
  db.close();
}

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  return { db, adapter: await getAdapter() };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-access-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("apiKeys access columns: upgrade from the previous schema", () => {
  it("adds the columns, keeps every row, and reads every existing key as unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();

    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["accessRestricted", "accessAllow", "accessBlock"]));

    const keys = await db.getApiKeys();
    expect(keys.map(k => k.monthlyCostLimitUsd)).toEqual([null, null]);
    expect(keys.map(k => [k.monthlyTokenLimit, k.providerUsageLimits])).toEqual([[null, null], [null, null]]);
    expect(keys.map((k) => [k.id, k.name, k.isActive, k.access])).toEqual([
      ["k1", "Default Key", true, { restricted: false, allow: [] }],
      ["k2", "paused", false, { restricted: false, allow: [] }],
    ]);
    expect(await db.validateApiKey("sk-legacy-one")).toBe(true);
    expect((await db.getApiKeyByKey("sk-legacy-one")).access.restricted).toBe(false);

    // The schema bump took the pre-change safety backup.
    const backups = fs.readdirSync(path.join(tempDir, "db", "backups"));
    expect(backups.some((d) => d.startsWith(`schema-1-to-${SCHEMA_VERSION}`))).toBe(true);
  });

  it("persists access through update, new keys default to unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const updated = await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main", "cx/gpt-5"] } });
    expect(updated.access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    // Unrelated updates (pause/resume) keep the access.
    await db.updateApiKey("k1", { isActive: false });
    expect((await db.getApiKeyById("k1")).access.restricted).toBe(true);

    const created = await db.createApiKey("fresh", "machine-1");
    expect(created.access).toEqual({ restricted: false, allow: [] });
    expect((await db.getApiKeyById(created.id)).access).toEqual({ restricted: false, allow: [] });
  });

  it("creates a key with both limits and preserves each independently across updates and restore", async () => {
    const { db } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const single = await import("@/app/api/keys/[id]/route.js");
    const payload = (body) => ({ json: async () => body });
    const access = { restricted: true, block: ["Main"] };
    const create = (access) => keys.POST(payload({ name: "limited", monthlyCostLimitUsd: 10, access }));
    expect((await create({ ...access, allow: [] })).status).toBe(400);
    const created = await (await create(access)).json();
    expect(created.access).toEqual(access);
    const update = (fields) => single.PUT(payload(fields), { params: Promise.resolve({ id: created.id }) });
    expect((await (await update({ monthlyCostLimitUsd: 5 })).json()).key.access).toEqual(access);
    const next = { restricted: true, block: ["openai/model-b"] };
    expect((await (await update({ access: next })).json()).key.monthlyCostLimitUsd).toBe(5);
    const backup = await db.exportDb();
    await update({ access: { restricted: false } });
    await db.importDb(backup);
    expect(await db.getApiKeyById(created.id)).toMatchObject({ access: next, monthlyCostLimitUsd: 5 });
  });

  it("export/import round-trips access; a backup without access restores unrestricted; malformed access is refused", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main"] } });
    const dump = await db.exportDb();
    expect(dump.apiKeys.find((k) => k.id === "k1").access).toEqual({ restricted: true, allow: ["Main"] });

    await db.importDb(dump);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main"] });

    const legacy = { ...dump, apiKeys: dump.apiKeys.map(({ access, ...rest }) => rest) };
    await db.importDb(legacy);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: false, allow: [] });

    const bad = { ...dump, apiKeys: [{ ...dump.apiKeys[0], access: { restricted: "yes", allow: [] } }] };
    await expect(db.importDb(bad)).rejects.toThrow(/access/);
    // The failed import rolled back: the previous rows are still there.
    expect((await db.getApiKeys()).length).toBe(2);
  });
});

describe("API key quota modes", () => {
  it("uses a repeating token interval from its first save and keeps the anchor when editing the amount", async () => {
    const { db } = await boot();
    const { getKeyAccessContext, enforceKeyAccess } = await import("@/sse/services/keyAccess.js");
    const { key, id } = await db.createApiKey("Custom tokens", "machine");
    const gate = async () => {
      const request = new Request("http://localhost/v1/chat/completions", { headers: { Authorization: `Bearer ${key}` } });
      return enforceKeyAccess(await getKeyAccessContext(request), "openai/gpt-4o");
    };
    const usage = timestamp => db.saveRequestUsage({
      timestamp, apiKey: key, provider: "openai", model: "gpt-4o", tokens: { prompt_tokens: 60, completion_tokens: 40 },
    });
    const startsAt = "2026-12-31T23:15:00.000Z";
    const resetsAt = "2027-01-01T04:15:00.000Z";

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(startsAt));
      await usage("2026-12-31T23:14:59.999Z");
      const saved = await db.updateApiKey(id, { monthlyTokenLimit: 100, quotaWindowHours: 5 });
      expect(saved.quotaWindowStartedAt).toBe(startsAt);
      expect(saved.quotaWindowUsage).toMatchObject({ startsAt, resetsAt, usedTokens: 0 });
      expect(await gate()).toBeNull();
      await usage(startsAt);
      await usage(startsAt);

      vi.setSystemTime(new Date("2027-01-01T04:14:59.999Z"));
      const blocked = await gate();
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("Retry-After")).toBe("Fri, 01 Jan 2027 04:15:00 GMT");
      expect(await db.updateApiKey(id, { monthlyTokenLimit: 200 })).toMatchObject({
        quotaWindowStartedAt: startsAt, quotaWindowUsage: { usedTokens: 100, resetsAt },
      });

      vi.setSystemTime(new Date(resetsAt));
      await usage(resetsAt);
      expect(await gate()).toBeNull();
      expect((await db.getApiKeyById(id, { includeUsage: true })).quotaWindowUsage).toMatchObject({
        startsAt: resetsAt, resetsAt: "2027-01-01T09:15:00.000Z", usedTokens: 100,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("round-trips an active USD interval and starts a fresh window when the interval changes", async () => {
    const { db, adapter } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const preview = await import("@/app/api/keys/preview/route.js");
    const payload = (body) => ({ json: async () => body });
    const create = (fields) => keys.POST(payload({ name: "Custom USD", ...fields }));
    for (const quotaWindowHours of [0, -1, 1.5, "12", Number.MAX_SAFE_INTEGER]) {
      expect((await create({ monthlyCostLimitUsd: 1, quotaWindowHours })).status).toBe(400);
    }
    expect((await create({ providerUsageLimits: { codex: 50 }, quotaWindowHours: 5 })).status).toBe(400);

    const start = "2026-12-10T10:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(start));
      const response = await create({ monthlyCostLimitUsd: 0.5, quotaWindowHours: 24 });
      expect(response.status).toBe(201);
      const { id, key, quotaWindowStartedAt } = await response.json();
      expect(quotaWindowStartedAt).toBe(start);
      await db.updatePricing({ openai: { "quota-test": { input: 1, output: 1 } } });
      await db.saveRequestUsage({ apiKey: key, provider: "openai", model: "quota-test", tokens: { prompt_tokens: 500000 } });
      const backup = await db.exportDb();

      const lookAhead = async quotaWindowHours => (await preview.POST(payload({
        target: "openai/quota-test", keyId: id, monthlyCostLimitUsd: 0.5, quotaWindowHours,
      }))).json();
      expect(await lookAhead(24)).toMatchObject({ eligible: false, reason: expect.stringContaining("2026-12-11T10:00:00.000Z") });
      expect(await lookAhead(48)).toMatchObject({ eligible: true });

      adapter.close();
      process.env.DATA_DIR = path.join(tempDir, "restore");
      const { db: restored } = await boot();
      await restored.importDb(backup);
      expect(await restored.getApiKeyById(id, { includeUsage: true })).toMatchObject({
        quotaWindowHours: 24, quotaWindowStartedAt: start, quotaWindowUsage: { spentUsd: 0.5, usedTokens: 500000 },
      });
      vi.setSystemTime(new Date("2026-12-10T11:00:00.000Z"));
      expect(await restored.updateApiKey(id, { quotaWindowHours: 48 })).toMatchObject({
        quotaWindowStartedAt: "2026-12-10T11:00:00.000Z",
        quotaWindowUsage: { spentUsd: 0, resetsAt: "2026-12-12T11:00:00.000Z" },
      });
      expect(await restored.updateApiKey(id, { monthlyCostLimitUsd: null })).toMatchObject({
        quotaWindowHours: null, quotaWindowStartedAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("previews unmetered Gemini embeddings and zero provider thresholds", async () => {
    const { db } = await boot();
    const preview = await import("@/app/api/keys/preview/route.js");
    const inspect = async (target, fields) => (await preview.POST({ json: async () => ({ target, ...fields }) })).json();
    const gemini = await inspect("gemini/gemini-embedding-001", { monthlyTokenLimit: 100 });
    expect(gemini.eligible).toBe(false);
    expect(gemini.targets[0].status).toBe("unmetered operation");

    await db.createCombo({ name: "BlockedCombo", models: ["cx/gpt-5", "gh/gpt-4o"] });
    await db.createCombo({ name: "MixedCombo", models: ["cx/gpt-5", "openai/gpt-4o"] });
    const quota = { providerUsageLimits: { codex: 0, github: 0 } };
    const blocked = await inspect("BlockedCombo", quota);
    expect(blocked.eligible).toBe(false);
    expect(blocked.targets.filter(row => row.status === "blocked by 0% provider threshold")).toHaveLength(2);
    expect(blocked.targets.every(row => row.usageThreshold === undefined)).toBe(true);

    const mixed = await inspect("MixedCombo", quota);
    expect(mixed.eligible).toBe(true);
    expect(mixed.targets).toContainEqual(expect.objectContaining({ target: "openai/gpt-4o", status: "eligible" }));
  });

  it("switches modes atomically and round-trips thresholds and model budgets", async () => {
    const { db } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const single = await import("@/app/api/keys/[id]/route.js");
    const preview = await import("@/app/api/keys/preview/route.js");
    const payload = (body) => ({ json: async () => body });
    const create = (fields) => keys.POST(payload({ name: "test", ...fields }));
    for (const fields of [
      { monthlyTokenLimit: 1.5 },
      { monthlyTokenLimit: -1 },
      { monthlyTokenLimit: "100" },
      { monthlyTokenLimit: 100, monthlyCostLimitUsd: 1 },
      { providerUsageLimits: {} },
      { providerUsageLimits: { github: 101 } },
      { providerUsageLimits: { codex: "50" } },
      { providerUsageLimits: { openai: 50 } },
      { providerUsageLimits: { deepseek: 50 } },
    ]) expect((await create(fields)).status).toBe(400);

    const { id } = await (await create({ monthlyTokenLimit: 500, modelBudgets: { "openai/gpt-4o": 3 } })).json();
    const update = (fields) => single.PUT(payload(fields), { params: Promise.resolve({ id }) });
    const providerUsageLimits = { codex: 50, github: 0, groq: 80 };
    expect((await update({ providerUsageLimits })).status).toBe(400);
    expect((await update({ providerUsageLimits, monthlyTokenLimit: null })).status).toBe(200);
    expect((await update({ isActive: false })).status).toBe(200);
    const backup = await db.exportDb();
    await update({ providerUsageLimits: null, monthlyCostLimitUsd: 5 });
    await db.importDb(backup);
    expect(await db.getApiKeyById(id)).toMatchObject({
      monthlyTokenLimit: null, monthlyCostLimitUsd: null, providerUsageLimits,
      isActive: false, modelBudgets: { "openai/gpt-4o": 3 },
    });
    const previewUsage = (fields) => preview.POST(payload({ target: "cx/gpt-5", ...fields }));
    expect(await (await previewUsage({ providerUsageLimits })).json()).toMatchObject({
      eligible: true, targets: expect.arrayContaining([expect.objectContaining({ target: "codex/gpt-5", usageThreshold: 50 })]),
    });
    const groqPreview = await preview.POST(payload({ target: "groq/llama-3.3-70b-versatile", providerUsageLimits }));
    expect(await groqPreview.json()).toMatchObject({
      eligible: true, targets: expect.arrayContaining([expect.objectContaining({ usageThreshold: 80 })]),
    });
    expect(await (await previewUsage({ monthlyTokenLimit: 0 })).json()).toMatchObject({
      eligible: false, reason: "Monthly token limit reached.",
    });
  });

  it("backfills and settles token usage once, restores it, and resets at UTC midnight", async () => {
    const { db, adapter } = await boot();
    const { runWithKeyQuota } = await import("@/sse/services/monthlyQuota.js");
    const { key, id } = await db.createApiKey("Test tokens", "machine");
    const usage = (timestamp, apiKey = key) => db.saveRequestUsage({
      timestamp, apiKey, provider: "openai", model: "quota-test",
      tokens: { prompt_tokens: 60, completion_tokens: 40, cached_tokens: 30, reasoning_tokens: 20 },
    });
    const monthStart = "2026-12-01T00:00:00.000Z";
    const nextMonth = "2027-01-01T00:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
      await usage("2026-11-30T23:59:59.999Z");
      await usage(monthStart);
      await usage(monthStart, "another-key");
      const ctx = { apiKey: key, monthlyTokenLimit: 200 };
      const current = await db.updateApiKey(id, { monthlyTokenLimit: 200 });
      expect(current.monthlyTokenUsage).toEqual({ usedTokens: 100, resetsAt: nextMonth });

      const dispatch = vi.fn(async () => new Response(new ReadableStream({
        async cancel() {
          await usage("2026-12-31T23:59:59.999Z");
        },
      }), { headers: { "Content-Type": "text/event-stream" } }));
      const first = await runWithKeyQuota(ctx, dispatch);
      expect(first.status).toBe(200);
      expect((await runWithKeyQuota(ctx, dispatch)).status).toBe(429);
      await first.body.cancel();
      await usage("2026-12-31T23:59:59.999Z");
      const blocked = await runWithKeyQuota(ctx, dispatch);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("Fri, 01 Jan 2027 00:00:00 GMT");
      expect(dispatch).toHaveBeenCalledTimes(1);

      const backup = await db.exportDb();
      adapter.close();
      process.env.DATA_DIR = path.join(tempDir, "restore");
      const { db: restored } = await boot();
      await restored.importDb(backup);
      const readKey = () => restored.getApiKeyById(id, { includeUsage: true });
      expect((await readKey()).monthlyTokenUsage.usedTokens).toBe(200);
      vi.setSystemTime(new Date(nextMonth));
      expect((await readKey()).monthlyTokenUsage.usedTokens).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("monthly API Cost quotas", () => {
  it("counts recorded, deduplicated cost per key and UTC month, including spend before a cap was set", async () => {
    const { db } = await boot();
    const { enforceKeyAccess, getKeyAccessContext } = await import("@/sse/services/keyAccess.js");
    const { key, id } = await db.createApiKey("Test", "machine");
    const request = new Request("http://localhost/v1/chat/completions?key=" + key);
    const gate = async () => enforceKeyAccess(await getKeyAccessContext(request), "openai/quota-test");
    await db.updatePricing({ openai: { "quota-test": { input: 1, output: 1 } } });
    const usage = (timestamp, apiKey = key) => db.saveRequestUsage({
      timestamp, apiKey, provider: "openai", model: "quota-test", tokens: { prompt_tokens: 500000 },
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
      await usage("2026-11-30T23:59:59.999Z");
      await usage("2026-12-01T00:00:00.000Z");
      await usage("2026-12-01T00:00:00.000Z"); // duplicate completion
      await usage("2026-12-01T00:00:00.000Z", "different-key");
      const capped = await db.updateApiKey(id, { monthlyCostLimitUsd: 0.75 });
      expect(capped.monthlyUsage).toEqual({ spentUsd: 0.5, resetsAt: "2027-01-01T00:00:00.000Z" });
      expect(await gate()).toBeNull();
      await usage("2026-12-31T23:59:59.999Z"); // admitted request finishes over budget
      expect((await gate()).status).toBe(429);
      await db.updateApiKey(id, { monthlyCostLimitUsd: 2 });
      expect(await gate()).toBeNull();
      await db.updateApiKey(id, { monthlyCostLimitUsd: 1 });
      expect((await gate()).status).toBe(429);
      vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
      expect(await gate()).toBeNull();
      await usage("2027-01-01T00:00:00.000Z");
      expect((await db.getApiKeyById(id, { includeUsage: true })).monthlyUsage.spentUsd).toBe(0.5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates create/update, preserves omitted limits, and clears a cap with null", async () => {
    const { db, adapter } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const single = await import("@/app/api/keys/[id]/route.js");
    const payload = (body) => ({ json: async () => body });
    const create = (fields) => keys.POST(payload({ name: "test", ...fields }));
    const unlimited = await (await create({})).json();
    expect(unlimited.monthlyCostLimitUsd).toBeNull();
    const created = await (await create({ monthlyCostLimitUsd: 0 })).json();
    const params = { params: Promise.resolve({ id: created.id }) };
    const update = (fields) => single.PUT(payload(fields), params);
    for (const invalid of [-1, "1", false, {}, Infinity]) {
      expect((await create({ monthlyCostLimitUsd: invalid })).status).toBe(400);
      expect((await update({ monthlyCostLimitUsd: invalid })).status).toBe(400);
    }
    expect((await (await update({ isActive: false })).json()).key.monthlyCostLimitUsd).toBe(0);
    await db.updatePricing({ openai: { "quota-test": { input: 1, output: 1 } } });
    const usage = { apiKey: created.key, provider: "openai", model: "quota-test", tokens: { prompt_tokens: 500000 } };
    await db.saveRequestUsage(usage);
    const backup = await db.exportDb();
    const cleared = await (await update({ monthlyCostLimitUsd: null })).json();
    expect(cleared.key.monthlyCostLimitUsd).toBeNull();
    expect(cleared.key.monthlyUsage).toBeUndefined();

    adapter.close();
    process.env.DATA_DIR = path.join(tempDir, "restore");
    const { db: restored } = await boot();
    await restored.importDb(backup);
    const readKey = () => restored.getApiKeyById(created.id, { includeUsage: true });
    expect(await readKey()).toMatchObject({ monthlyCostLimitUsd: 0, monthlyUsage: { spentUsd: 0.5 } });
    await restored.saveRequestUsage({ ...usage, timestamp: new Date().toISOString() });
    await restored.importDb(backup);
    expect((await readKey()).monthlyUsage.spentUsd).toBe(1);
  });
});
